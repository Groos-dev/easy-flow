import { setLanguage } from '../shared/i18n.ts'
import { t as tr } from "../shared/i18n.ts"
import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, Notification, screen, session, shell } from 'electron'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RunningBoardServer } from '../../server/index.ts'
import { createFileSync } from '../../server/file-sync.ts'
import { createLogger, setLogLevel, startFileLogging } from '../../server/log.ts'
import { appIconPng, scanOpenTargets } from '../../server/open-with.ts'
import { openExternalLink } from './open-links.ts'
import { placePanel, readPanelPosition, writePanelPosition } from './panel-position.ts'
import { createAttentionService, type AttentionService } from './attention.ts'
import { isNotificationMode } from '../shared/notification-mode.ts'
import { isTheme } from '../shared/theme.ts'
import { iconFile } from '../../server/app-paths.ts'

// 首帧渲染前露出的就是窗口底色
// 取值与 styles.css 的 --bg 保持一致
function windowBackground(): string {
  return nativeTheme.shouldUseDarkColors ? '#0f1115' : '#f7f8fa'
}

// 开发态 resourcesPath 是 Electron 自带目录。安装包里通知要读归档外的 png。
const ICON = iconFile(app.isPackaged, process.resourcesPath, __dirname)

let win: BrowserWindow | null = null
// mini 面板窗（见下方 mini 面板段）
let panel: BrowserWindow | null = null
let panelPinned = false
// 待主窗口渲染层取走的「打开需求」请求
let pendingOpen: { project: string; slug: string } | null = null
let boardServer: RunningBoardServer | null = null
let fileSync: ReturnType<typeof createFileSync> | null = null
/**
 * 会话事件 → dock 红点 / 系统通知。
 * 检测放主进程，窗口收起也能发现。
 */
let attention: AttentionService | null = null
let stopAttention: (() => void) | null = null
let stopFileLogging: (() => void) | null = null
const log = createLogger('open')
const rendererLog = createLogger('renderer')

// 开发时开远程调试端口，便于用 CDP 检查渲染进程（黑屏/白屏排查）。
// 必须在 app ready 之前设置。端口避开 Chrome 惯用的 9222。
if (process.env.EASY_FLOW_DEBUG === '1') {
  app.commandLine.appendSwitch('remote-debugging-port', process.env.EASY_FLOW_DEBUG_PORT ?? '9229')
}

const CSP_NONCE = randomBytes(16).toString('base64')

/**
 * CSP 必须按环境区分：
 *   dev  — Vite 会注入内联脚本（@react-refresh、@vite/client）并开 HMR WebSocket，
 *          script-src 必须放开 inline 与 ws，否则渲染层整页白/黑屏。
 *          这里**不能**带 nonce：按 CSP 规范，script-src 里出现 nonce 时 'unsafe-inline' 直接失效，
 *          内联的 @react-refresh 预置脚本会被拦掉，插件报「can't detect preamble」整页空白。
 *   prod — 渲染层是本地打包文件，内联脚本只放行带 CSP_NONCE 的那一条。
 */
const CSP_DEV =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
  "connect-src 'self' ws://localhost:* http://localhost:* http://127.0.0.1:*; img-src 'self' data:"
const CSP_PROD =
  `default-src 'self'; script-src 'self' 'nonce-${CSP_NONCE}'; style-src 'self' 'unsafe-inline'; ` +
  "connect-src 'self' http://127.0.0.1:*; img-src 'self' data:"

function applyCsp(): void {
  const policy = process.env.ELECTRON_RENDERER_URL ? CSP_DEV : CSP_PROD
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [policy],
      },
    })
  })
}

// ---------------------------------------------------------------- mini 面板

/**
 * mini 面板用于在不同应用之间快速打开最近活跃的需求。
 */
const PANEL_SIZE = { width: 420, height: 480 }

// 上次呼出位置存 userData，跨重启生效
function panelPositionFile(): string {
  return join(process.env.EASY_FLOW_USER_DATA!, 'panel-position.json')
}

function savePanelPosition(): void {
  if (!panel || panel.isDestroyed()) return
  const [x, y] = panel.getPosition()
  writePanelPosition(panelPositionFile(), { x, y })
}

// 拖动不一定有 'moved'，收起来之前再落一次
function hidePanel(automatic = false): void {
  if (!panel || panel.isDestroyed() || (automatic && panelPinned)) return
  savePanelPosition()
  panel.hide()
}

function createPanel(): void {
  panel = new BrowserWindow({
    ...PANEL_SIZE,
    show: false,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    backgroundColor: windowBackground(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: [`--easy-flow-csp-nonce=${CSP_NONCE}`],
    },
  })

  // 跟随当前 Space：默认行为把窗口钉在创建时所在的桌面，呼出时反把人拽回主窗口那屏。
  // skipTransformProcessType 不能省——不传时 Electron 会为 visibleOnFullScreen 调 dock.hide()，
  // 把带 Dock 图标的主窗口应用的图标吞掉
  panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })

  // 外链走系统浏览器（会话 deeplink、MR 等链接），不在面板窗里开
  panel.webContents.setWindowOpenHandler(({ url }) => {
    void openExternal(url).catch(() => {})
    return { action: 'deny' }
  })

  panel.on('blur', () => hidePanel(true))
  panel.on('closed', () => {
    panel = null
    panelPinned = false
  })
  // 'moved' 在拖动落定后触发；程序化 setPosition 也会发，无害（存的就是当前值）
  panel.on('moved', savePanelPosition)

  if (process.env.ELECTRON_RENDERER_URL) {
    void panel.loadURL(`${process.env.ELECTRON_RENDERER_URL}/mini.html`)
  } else {
    void panel.loadFile(join(__dirname, '../renderer/mini.html'))
  }
}

function showPanel(): void {
  if (!panel || panel.isDestroyed()) createPanel()
  panel!.setAlwaysOnTop(true, 'floating')

  // 回到上次收起来的地方；越界由 placePanel 夹回屏幕内
  const at = placePanel(
    readPanelPosition(panelPositionFile()),
    PANEL_SIZE,
    screen.getAllDisplays().map((d) => d.workArea),
    screen.getCursorScreenPoint(),
  )
  panel!.setPosition(at.x, at.y)

  panel!.show()
  panel!.focus()
  // 呼出即聚焦过滤框、顺手重拉数据——上次呼出后 agent 可能又动了看板
  panel!.webContents.send('easy-flow:panel-shown')
}

function togglePanel(): void {
  if (panel && !panel.isDestroyed() && panel.isVisible()) {
    if (panelPinned) panel.focus()
    else hidePanel()
  } else {
    showPanel()
  }
}

// 默认快捷键。用户改了存在配置里（见设置页的「快捷键」）
const DEFAULT_SHORTCUT = 'CommandOrControl+Shift+E'
// 当前生效的快捷键，改的时候要先摘掉旧的
let panelShortcut = DEFAULT_SHORTCUT

/**
 * 换绑快捷键。先注册新的，成功再摘旧的——新组合被别的应用占着时，
 * 旧的还留在手上，不至于两个都用不了。
 */
function rebindShortcut(accel: string): boolean {
  if (accel === panelShortcut) return true
  if (!globalShortcut.register(accel, togglePanel)) return false
  globalShortcut.unregister(panelShortcut)
  panelShortcut = accel
  return true
}

// 2x 图在 16pt 菜单里才清晰；转换结果按 app 路径缓存
const menuIcons = new Map<string, Electron.NativeImage>()

function openTargetIcon(appPath: string): Electron.NativeImage | undefined {
  const hit = menuIcons.get(appPath)
  if (hit) return hit
  try {
    const png = appIconPng(appPath)
    if (!png) return undefined
    const image = nativeImage.createEmpty()
    image.addRepresentation({ scaleFactor: 2, buffer: readFileSync(png) })
    if (!image.isEmpty()) menuIcons.set(appPath, image)
    return image.isEmpty() ? undefined : image
  } catch {
    return undefined
  }
}

// Electron 没有「用指定 app 打开」，macOS 上这条就是它
function openInApp(appPath: string, dir: string): void {
  execFile('open', ['-a', appPath, dir], () => {})
}

// 系统打开的失败在这里统一记录。
async function openExternal(url: string): Promise<void> {
  log.debug(`openExternal url=${url}`)
  try {
    await openExternalLink(url, (target) => shell.openExternal(target))
    log.debug('openExternal ok')
  } catch (error) {
    log.error(`openExternal failed: ${(error as Error).message}`)
    throw error
  }
}

// 主窗口前置并打开需求。窗口被关过就重建（macOS 常态）
async function openRequirement(payload: { project: string; slug: string }): Promise<void> {
  if (!win || win.isDestroyed()) {
    // 新窗口的渲染层订阅可能还没挂上，
    // 先存着等它来取（见 take-pending-open）
    pendingOpen = payload
    await createWindow()
  }
  if (!win || win.isDestroyed()) return
  // 应用被 Cmd+H 隐藏时，只 show/focus 窗口不一定能把整个 app 拉回来
  if (process.platform === 'darwin') {
    app.show()
    app.focus({ steal: true })
  }
  win.show()
  win.focus()
  win.webContents.send('easy-flow:open-requirement', payload)
}

// 通知服务还没起来时（窗口极早加载）也要给设置页一个完整形状
function fallbackAttentionInfo(): { supported: boolean; lastFailure: string } {
  return { supported: Notification.isSupported(), lastFailure: '' }
}

function notificationSettingsUrl(): string | null {
  if (process.platform === 'darwin') {
    return 'x-apple.systempreferences:com.apple.Notifications-Settings.extension'
  }
  if (process.platform === 'win32') return 'ms-settings:notifications'
  return null
}

function registerIpc(): void {
  ipcMain.handle('easy-flow:pick-directory', async () => {
    const result = await dialog.showOpenDialog(win ?? undefined!, {
      get title() { return tr("Choose data directory") },
      properties: ['openDirectory', 'createDirectory'],
    })
    return result.canceled || !result.filePaths.length ? null : result.filePaths[0]
  })

  // 设置页的「快捷键」：取值与改绑都归主进程（globalShortcut 只在这儿）
  ipcMain.handle('easy-flow:get-shortcut', () => ({
    shortcut: panelShortcut,
    fallback: DEFAULT_SHORTCUT,
  }))

  ipcMain.handle('easy-flow:set-shortcut', async (_event, accel: string) => {
    const next = accel.trim()
    if (!next) return { ok: false, get error() { return tr("The shortcut cannot be empty") } }
    if (!rebindShortcut(next)) {
      return { ok: false, get error() { return tr("Cannot register {0}; it may be used by another application. Choose another shortcut.", [next]) } }
    }
    try {
      const { writeConfig } = await import('../../server/config.ts')
      writeConfig({ panelShortcut: next })
    } catch (e) {
      // 注册已经生效，只是没记住；下次启动会回到旧值，得说出来
      return { ok: true, shortcut: next, get error() { return tr("Applied, but could not save the configuration: {0}", [(e as Error).message]) } }
    }
    return { ok: true, shortcut: next }
  })

  // mini 面板点「详情」、系统通知被点：主窗口前置并跳到该需求
  ipcMain.handle('easy-flow:open-requirement', async (_event, payload: { project: string; slug: string }) => {
    await openRequirement(payload)
  })

  // 设置页的「通知」：系统能力与最近一次投递失败原因。
  // macOS 的允许/拒绝读不到
  ipcMain.handle('easy-flow:notification-info', () => attention?.info() ?? fallbackAttentionInfo())
  ipcMain.handle(
    'easy-flow:notification-test',
    () => attention?.test() ?? Promise.resolve({ ...fallbackAttentionInfo(), delivered: false, timedOut: false }),
  )

  // 设置页的「通知时机」：写进配置并即时生效，不用重启
  ipcMain.handle('easy-flow:notification-mode', () => attention?.mode() ?? 'unfocused')
  ipcMain.handle('easy-flow:set-notification-mode', async (_event, value: unknown) => {
    if (!isNotificationMode(value)) return { ok: false, get error() { return tr("Unknown notification mode") } }
    try {
      const { writeConfig } = await import('../../server/config.ts')
      writeConfig({ notificationMode: value })
      attention?.setMode(value)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: (err as Error).message }
    }
  })
  ipcMain.handle('easy-flow:open-notification-settings', async () => {
    const url = notificationSettingsUrl()
    if (!url) return { ok: false }
    await shell.openExternal(url)
    return { ok: true }
  })

  // 设置页换了主题：配置由服务端写
  // 这里只把原生外观跟上
  ipcMain.on('easy-flow:set-native-theme', (_event, value: unknown) => {
    if (!isTheme(value)) return
    nativeTheme.themeSource = value
    const background = windowBackground()
    if (win && !win.isDestroyed()) win.setBackgroundColor(background)
    if (panel && !panel.isDestroyed()) panel.setBackgroundColor(background)
  })

  // 渲染层起来时取走待打开的需求：事件早于订阅就会丢，靠这一份兜底
  ipcMain.handle('easy-flow:take-pending-open', () => {
    const p = pendingOpen
    pendingOpen = null
    return p
  })

  // worktree / 需求目录那一行：右键或 ⌥ 点弹原生菜单
  ipcMain.handle('easy-flow:open-with-menu', async (_event, payload: { path: string }) => {
    const dir = String(payload?.path ?? '')
    if (!dir) return null
    const items = scanOpenTargets().map((t) => ({ ...t, icon: openTargetIcon(t.app) }))
    const { readConfig } = await import('../../server/config.ts')
    const defaultOpen = readConfig().openWith
    return new Promise<string | null>((resolve) => {
      let picked: string | null = null
      const pick = (id: string, run: () => void) => () => {
        picked = id
        run()
        resolve(id)
      }
      const template: Electron.MenuItemConstructorOptions[] = [
        {
          get label() { return tr("Open in Finder") },
          type: 'checkbox',
          checked: defaultOpen === '',
          click: pick('finder', () => void shell.openPath(dir)),
        },
      ]
      if (items.length) {
        template.push({ type: 'separator' })
        for (const t of items) {
          template.push({
            label: t.label,
            icon: t.icon,
            type: 'checkbox',
            checked: t.id === defaultOpen,
            click: pick(t.id, () => openInApp(t.app, dir)),
          })
        }
      }
      template.push({ type: 'separator' }, { get label() { return tr("Copy path") }, click: pick('copy', () => clipboard.writeText(dir)) })
      // 点菜单外面关掉时也走到这儿：没选就是没选
      Menu.buildFromTemplate(template).popup({ window: win ?? undefined, callback: () => resolve(picked) })
    })
  })

  // 渲染层的外链统一走这里：Codex 会话深链需要指定 bundle，其它仍交给系统
  ipcMain.handle('easy-flow:open-external', (event, url: string) => {
    log.debug(`ipc open-external url=${String(url)} sender=${event.sender.getURL()}`)
    return openExternal(String(url))
  })

  ipcMain.handle('easy-flow:panel-pin', (event, pinned: unknown) => {
    if (event.sender !== panel?.webContents) return false
    if (typeof pinned === 'boolean') panelPinned = pinned
    return panelPinned
  })
  ipcMain.on('easy-flow:panel-hide', (_event, automatic?: boolean) => hidePanel(automatic === true))
}

/**
 * 设置入口就在这里：Cmd+, 是 macOS 的系统级约定，挂在应用菜单里最正统
 * （从菜单栏也能打开，不只是快捷键）。渲染层不再自绘入口。
 */
function registerMenu(): void {
  const send = () => win?.webContents.send('easy-flow:open-settings')
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: 'about', label: tr('About easy-flow') },
        { type: 'separator' },
        { get label() { return tr("Settings…") }, accelerator: 'CommandOrControl+,', click: send },
        { type: 'separator' },
        { role: 'services', label: tr('Services') },
        { type: 'separator' },
        { role: 'hide', label: tr('Hide easy-flow') },
        { role: 'hideOthers', label: tr('Hide Others') },
        { role: 'unhide', label: tr('Show All') },
        { type: 'separator' },
        { role: 'quit', label: tr('Quit easy-flow') },
      ],
    },
    {
      get label() { return tr("Edit") },
      submenu: [
        { role: 'undo', label: tr('Undo') },
        { role: 'redo', label: tr('Redo') },
        { type: 'separator' },
        { role: 'cut', label: tr('Cut') },
        { role: 'copy', label: tr('Copy') },
        { role: 'paste', label: tr('Paste') },
        { role: 'selectAll', label: tr('Select All') },
      ],
    },
    {
      get label() { return tr("View") },
      submenu: [
        { role: 'reload', label: tr('Reload') },
        { role: 'toggleDevTools', label: tr('Toggle Developer Tools') },
        { type: 'separator' },
        { role: 'resetZoom', label: tr('Actual Size') },
        { role: 'zoomIn', label: tr('Zoom In') },
        { role: 'zoomOut', label: tr('Zoom Out') },
        { type: 'separator' },
        { role: 'togglefullscreen', label: tr('Toggle Full Screen') },
      ],
    },
    { get label() { return tr("Window") }, submenu: [{ role: 'minimize', label: tr('Minimize') }, { role: 'close', label: tr('Close') }] },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

/**
 * 一次性初始化：配置、IPC、菜单、CSP、内嵌服务、终端管理。
 * 必须在建窗之前完成，且只能跑一次——重复注册 IPC 会抛错、
 * 重复启动服务会 EADDRINUSE，结果就是窗口再也开不出来。
 */
let booted = false

async function boot(): Promise<void> {
  if (booted) return
  booted = true

  // ★ 必须在 import server 之前设置：配置层用它定位 userData。
  //   ESM 的 import 是静态提升的，所以这里用动态 import。
  process.env.EASY_FLOW_USER_DATA = app.getPath('userData')
  process.env.EASY_FLOW_CONFIG = join(app.getPath('userData'), 'config.json')
  const { readConfig } = await import('../../server/config.ts')
  setLanguage(readConfig().language)
  setLogLevel(readConfig().logLevel)
  stopFileLogging = startFileLogging(join(app.getPath('userData'), 'logs', 'app.log'))
  // server 侧读不到 package.json（被单独打包成 chunk），版本号由这里注入
  process.env.EASY_FLOW_VERSION = app.getVersion()
  if (app.isPackaged) process.env.EASY_FLOW_RESOURCES = process.resourcesPath
  const { startBoardServer, DEFAULT_PORT } = await import('../../server/index.ts')

  registerIpc()
  registerMenu()
  applyCsp()
  fileSync = createFileSync(join(__dirname, 'sync-worker.js'))
  boardServer = await startBoardServer({
    syncFiles: dir => fileSync!.scan(dir),
    onLanguageChange: () => registerMenu(),
    port: DEFAULT_PORT,
    // pull / hook / 点 pet 之后立刻刷通知层，不再靠主进程定时轮询
    onAttention: () => attention?.refresh(),
  })
  const config = readConfig()
  // 原生外观（菜单、表单控件）在建窗之前定下来
  // 否则首帧会先按系统色闪一下
  nativeTheme.themeSource = config.theme
  attention = createAttentionService({
    file: join(app.getPath('userData'), 'attention.json'),
    getWindow: () => win,
    isPanelVisible: () => Boolean(panel && !panel.isDestroyed() && panel.isVisible()),
    mode: config.notificationMode,
    icon: ICON,
    openRequirement: (target) => void openRequirement(target),
    openExternal: (url) => { void openExternal(url).catch(() => {}) },
    onFailure: (message) => {
      if (win && !win.isDestroyed()) win.webContents.send('easy-flow:notification-failed', message)
    },
  })
  stopAttention = attention.start(() => boardServer?.attentionSnapshot() ?? [])
  // 极端情况下窗口先于服务建好（并发 createWindow），这里补一次
  attention.refreshBadge()

  // mini 面板的全局快捷键：取用户改过的，没改过就是默认
  panelShortcut = config.panelShortcut || DEFAULT_SHORTCUT
  if (!globalShortcut.register(panelShortcut, togglePanel)) {
    // 被别的应用占用时 register 返回 false。回落到默认，至少还能呼出——
    // 否则用户改的那个键失效后，面板就再没有入口了
    log.warn(`shortcut registration failed: ${panelShortcut}`)
    if (panelShortcut !== DEFAULT_SHORTCUT && globalShortcut.register(DEFAULT_SHORTCUT, togglePanel)) {
      panelShortcut = DEFAULT_SHORTCUT
    }
  }
}

async function createWindow(): Promise<void> {
  await boot()
  // 已有窗口就把它带到前台，不再新建（macOS 从 Dock 重开走这里）
  if (win && !win.isDestroyed()) {
    win.show()
    win.focus()
    return
  }

  // macOS 的开发态 dock 图标是 Electron 自带的，得显式换；其它平台认 BrowserWindow 的 icon
  if (process.platform === 'darwin') app.dock?.setIcon(nativeImage.createFromPath(ICON))

  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'easy-flow',
    icon: ICON,
    titleBarStyle: 'hiddenInset',
    // 显式固定交通灯位置：默认位置随系统浮动，顶栏左侧的留白没法跟它对齐
    trafficLightPosition: { x: 16, y: 15 },
    backgroundColor: windowBackground(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: [`--easy-flow-csp-nonce=${CSP_NONCE}`],
    },
  })

  win.webContents.on('console-message', (_event, level, message) => {
    if (level >= 3) rendererLog.error(message)
    else if (level === 2) rendererLog.warn(message)
    else if (level === 1) rendererLog.info(message)
    else rendererLog.debug(message)
  })

  // 外链走系统浏览器，不在应用内打开
  win.webContents.setWindowOpenHandler(({ url }) => {
    log.debug(`window.open url=${url}`)
    void openExternal(url).catch(() => {})
    return { action: 'deny' }
  })

  // Windows 的 overlay badge 挂在窗口上：
  // 新建的窗口要把当前数量补挂回去
  attention?.refreshBadge()

  win.on('closed', () => {
    win = null
  })

  // Windows 的任务栏闪烁只在有人回来看时停；
  // macOS 的 badge 不清，等事件自己消账
  win.on('focus', () => attention?.handleWindowFocus())

  if (process.env.ELECTRON_RENDERER_URL) {
    await win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    await win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

void app.whenReady()
  .then(createWindow)
  .catch((err) => {
    log.error('startup failed: %s', err)
  })

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    void createWindow().catch((err) => {
      log.error('window creation failed: %s', err)
    })
  }
})

app.on('before-quit', () => {
  stopAttention?.()
  boardServer?.close()
  void fileSync?.close()
})

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
  stopFileLogging?.()
})
