// Client for the TemanLabsOS server (server/ in this repo). Paths are same-origin: in production
// the Go binary serves this app, and in development Vite proxies /api and /ws to it.
import type {
  CommandBook,
  FileDetails,
  CommandsInfo,
  ConvertInfo,
  ConvertRequest,
  ConvertTask,
  MediaProbe,
  ReleaseStatus,
  HardwareInfo,
  AppHealth,
  MovePreview,
  MovedApp,
  HistoryData,
  HistoryRange,
  StartupApp,
  ShareLink,
  ShareLinks,
  BrowseList,
  DownloadItem,
  DownloadMode,
  Downloads,
  MediaTools,
  RecChannel,
  Recorder,
  BackupApp,
  BackupDestination,
  BackupFile,
  BackupPlan,
  BackupPlanSettings,
  BackupVersion,
  BackupsInfo,
  TagColor,
  TrashItem,
  CloudInfo,
  FormatFS,
  StorageInfo,
  TrueNasApp,
  RouterInput,
  RoutersInfo,
  SpeedConfig,
  DesktopLook,
  ServerPort,
  PlaybackInfo,
  SpeedInfo,
  SpeedRange,
  OoklaServer,
  RouterSearch,
  ZfsInfo,
  ZfsSnapshot,
  StoreAppDetails,
  StoreListing,
  AppConfig,
  AppUpdates,
  K8sActionRequest,
  K8sMovedApp,
  K8sMovePlan,
  K8sResources,
  K8sStatus,
  AptUpdate,
  BlockDevice,
  Crontab,
  DiskUsage,
  FirewallRule,
  Job,
  LogEntry,
  LogView,
  NetConnection,
  NetInterface,
  SystemAccount,
  SystemGroup,
  SystemTimer,
  TimeInfo,
  UpdatesInfo,
  AppFrame,
  ContainerInfo,
  CustomAppSpec,
  FileEntry,
  InstalledApp,
  ListenPort,
  ProcessInfo,
  ServiceAction,
  ServiceInfo,
  SearchMatch,
  SmbInfo,
  SmbSession,
  SmbShareSpec,
  Session,
  StoreApp,
  SystemStats,
  WallpaperImage,
  AdblockStatus,
  Device,
  SignedInBrowser,
  DeviceInput,
  DeviceStatus,
  FoundDevice,
  RemoteEngine,
} from './types'

/** Fired when any request comes back 401, so the app can show the login screen. */
export const UNAUTHORIZED_EVENT = 'temanlabs:unauthorized'
/** Fired when a request comes back 423: the session is locked (another tab locked it, say). */
export const LOCKED_EVENT = 'temanlabs:locked'

export class ApiError extends Error {
  readonly status: number
  /** A fix the server knows for it, which the UI can offer (e.g. "galleryDev"). */
  readonly fix?: string
  constructor(message: string, status: number, fix?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.fix = fix
  }
}

interface RequestOptions {
  json?: unknown
  body?: BodyInit
  headers?: Record<string, string>
  /** Read the response as text instead of JSON. */
  text?: boolean
}

async function request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { ...options.headers }
  let body = options.body
  if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(options.json)
  }
  const res = await fetch(path, { method, headers, body, credentials: 'same-origin' })
  if (res.status === 401 && path !== '/api/login') window.dispatchEvent(new Event(UNAUTHORIZED_EVENT))
  if (res.status === 423) window.dispatchEvent(new Event(LOCKED_EVENT))
  if (!res.ok) {
    let message = res.statusText || `Request failed (${res.status})`
    let fix: string | undefined
    try {
      const data = (await res.json()) as { error?: string; fix?: string }
      if (data.error) message = data.error
      fix = data.fix
    } catch {
      // Not JSON; keep the status text.
    }
    throw new ApiError(message, res.status, fix)
  }
  if (res.status === 204) return undefined as T
  // 202 Accepted: a job started; some answers name it ({ job }), others say nothing.
  if (res.status === 202) {
    const body = await res.text()
    return (body ? JSON.parse(body) : undefined) as T
  }
  return (options.text ? res.text() : res.json()) as Promise<T>
}

const query = (params: Record<string, string>) => `?${new URLSearchParams(params)}`

export interface UploadOptions {
  /** Subfolder of dir to put the file in, created as needed ("Photos/2026"). */
  rel?: string
  onProgress?: (loaded: number, total: number) => void
  signal?: AbortSignal
}

export const httpApi = {
  me: () => request<Session>('GET', '/api/me'),
  login: (password: string) => request<Session>('POST', '/api/login', { json: { password } }),
  logout: () => request<void>('POST', '/api/logout'),
  changePassword: (current: string, next: string) => request<void>('POST', '/api/password', { json: { current, next } }),
  /** Locks this browser's session; only unlock works until the password is entered. */
  lock: () => request<void>('POST', '/api/lock'),
  unlock: (password: string) => request<void>('POST', '/api/unlock', { json: { password } }),
  signedInBrowsers: () => request<SignedInBrowser[]>('GET', '/api/sessions'),
  signOutBrowser: (id: string) => request<void>('DELETE', `/api/sessions/${encodeURIComponent(id)}`),
  signOutOtherBrowsers: () => request<void>('POST', '/api/sessions/end-others'),

  getSystemStats: () => request<SystemStats>('GET', '/api/system'),

  getCatalog: () => request<StoreApp[]>('GET', '/api/store'),
  /** Every app in the stores (and the built-in picks), and the stores themselves. */
  appStore: () => request<StoreListing>('GET', '/api/appstore'),
  storeApp: (id: string) => request<StoreAppDetails>('GET', `/api/appstore/apps/${encodeURIComponent(id)}`),
  /** Installs a store app with the reviewed settings; returns the installed app's ID. */
  installStoreApp: async (id: string, body: { appId: string; yaml?: string; service?: string; spec?: CustomAppSpec }) =>
    (await request<{ id: string }>('POST', `/api/appstore/apps/${encodeURIComponent(id)}/install`, { json: body })).id,
  refreshStores: () => request<void>('POST', '/api/appstore/refresh'),
  setStoreSources: (urls: string[]) => request<void>('PUT', '/api/appstore/sources', { json: { urls } }),
  listApps: () => request<InstalledApp[]>('GET', '/api/apps'),
  /** Returns once the install has started; the app shows as "installing" until it finishes. */
  installApp: (id: string) => request<void>('POST', `/api/apps/${encodeURIComponent(id)}/install`),
  /** Removes the app's containers; with deleteData also its volumes and /DATA/AppData folders. */
  uninstallApp: (id: string, deleteData = false) =>
    request<void>('DELETE', `/api/apps/${encodeURIComponent(id)}${deleteData ? '?data=1' : ''}`),
  appConfig: (id: string, service?: string) =>
    request<AppConfig>('GET', `/api/apps/${encodeURIComponent(id)}/config${service ? query({ service }) : ''}`),
  /** Saves the form (spec) or the whole compose file (yaml); the returned job recreates the containers. */
  saveAppConfig: (id: string, body: { yaml?: string; service?: string; spec?: CustomAppSpec }) =>
    request<{ job: string }>('PUT', `/api/apps/${encodeURIComponent(id)}/config`, { json: body }),
  /** Pulls newer images and recreates the app's containers, as a job. */
  updateApp: (id: string) => request<{ job: string }>('POST', `/api/apps/${encodeURIComponent(id)}/update`),
  /** Which apps have newer images; refresh asks the registries again now. */
  appUpdates: (refresh = false) => request<AppUpdates>('GET', `/api/apps/updates${refresh ? '?refresh=1' : ''}`),
  setAppRunning: (id: string, running: boolean) =>
    request<void>('POST', `/api/apps/${encodeURIComponent(id)}/${running ? 'start' : 'stop'}`),
  /** Starts a Manual Install; the new app shows as "installing" under the returned ID. */
  installCustomApp: async (spec: CustomAppSpec) =>
    (await request<{ id: string }>('POST', '/api/apps/custom', { json: spec })).id,
  listNetworks: () => request<string[]>('GET', '/api/networks'),
  /** How to show an app in a window: directly, or through the server's proxy (proxy: always). */
  /** Checks a Basic login with the app and keeps it on the server; the proxy sends it from then on. */
  appSignIn: (id: string, username: string, password: string) =>
    request<void>('PUT', `/api/apps/${encodeURIComponent(id)}/signin`, { json: { username, password } }),
  appSignOut: (id: string) => request<void>('DELETE', `/api/apps/${encodeURIComponent(id)}/signin`),
  appFrame: (id: string, proxy = false) => request<AppFrame>('GET', `/api/apps/${encodeURIComponent(id)}/frame${proxy ? '?proxy=1' : ''}`),

  listContainers: () => request<ContainerInfo[]>('GET', '/api/containers'),
  containerAction: (id: string, action: 'start' | 'stop' | 'restart') =>
    request<void>('POST', `/api/containers/${encodeURIComponent(id)}/${action}`),
  containerLogs: (id: string, tail = 300) =>
    request<string>('GET', `/api/containers/${encodeURIComponent(id)}/logs${query({ tail: String(tail) })}`, { text: true }),

  listPorts: () => request<ListenPort[]>('GET', '/api/ports'),
  listServices: () => request<ServiceInfo[]>('GET', '/api/services'),
  serviceAction: (unit: string, action: ServiceAction) =>
    request<void>('POST', `/api/services/${encodeURIComponent(unit)}/${action}`),
  serviceLogs: (unit: string, lines = 300) =>
    request<string>('GET', `/api/services/${encodeURIComponent(unit)}/logs${query({ lines: String(lines) })}`, { text: true }),
  listProcesses: () => request<ProcessInfo[]>('GET', '/api/processes'),

  k8s: () => request<K8sStatus>('GET', '/api/k8s'),
  installK8s: () => request<void>('POST', '/api/k8s/install'),
  uninstallK8s: () => request<void>('POST', '/api/k8s/uninstall'),
  k8sResources: (namespace: string) => request<K8sResources>('GET', `/api/k8s/resources${query({ namespace })}`),
  /** Runs a change; resolves to kubectl's output and the equivalent command. */
  k8sAction: (a: K8sActionRequest) => request<{ output: string; command: string }>('POST', '/api/k8s/action', { json: a }),
  k8sText: (view: 'logs' | 'describe' | 'yaml', kind: string, name: string, namespace: string) =>
    request<{ text: string; command: string }>('GET', `/api/k8s/text/${view}${query({ kind, name, namespace })}`),
  /** Docker containers moved to Kubernetes. */
  k8sMoved: () => request<K8sMovedApp[]>('GET', '/api/k8s/moved'),
  k8sMovePlan: (container: string, replicas: number) =>
    request<K8sMovePlan>('GET', `/api/k8s/move/${encodeURIComponent(container)}${query({ replicas: String(replicas) })}`),
  /** Starts the move (job "k8s-move"). */
  k8sMove: (container: string, replicas: number) => request<void>('POST', '/api/k8s/move', { json: { container, replicas } }),
  /** Starts moving it back to Docker (job "k8s-move"). */
  k8sMoveBack: (name: string) => request<void>('POST', '/api/k8s/move-back', { json: { name } }),
  /** Starts taking a new build of its image from Docker (job "k8s-move"). */
  k8sMoveUpdate: (name: string) => request<void>('POST', '/api/k8s/move-update', { json: { name } }),

  // A job that hasn't written anything yet still has a log to read.
  job: async (kind: string) => {
    const j = await request<Job>('GET', `/api/jobs/${encodeURIComponent(kind)}`)
    return { ...j, log: j.log ?? [] }
  },
  updates: () => request<UpdatesInfo>('GET', '/api/updates'),
  checkUpdates: () => request<void>('POST', '/api/updates/check'),
  /** Upgrades everything, or just the named packages. */
  installUpdates: (packages: AptUpdate['name'][] = []) => request<void>('POST', '/api/updates/install', { json: { packages } }),
  power: (action: 'restart' | 'shutdown') => request<void>('POST', `/api/power/${action}`),
  timeInfo: () => request<TimeInfo>('GET', '/api/time'),
  setTime: (change: { timezone?: string; ntp?: boolean; hostname?: string }) => request<void>('POST', '/api/time', { json: change }),

  logs: (params: { view?: LogView; unit?: string; since?: string; q?: string; lines?: number; after?: string }) => {
    const p: Record<string, string> = {}
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '' && v !== 'all') p[k] = String(v)
    return request<{ entries: LogEntry[]; cursor: string }>('GET', `/api/logs${query(p)}`)
  },

  disks: () => request<BlockDevice[]>('GET', '/api/disks'),
  mountDisk: (device: string, mount: boolean) => request<{ message: string }>('POST', '/api/disks/mount', { json: { device, mount } }),
  /** Mounts a partition now and at every startup (via /etc/fstab), or stops doing so. */
  setAutomount: (device: string, enable: boolean, target?: string) =>
    request<void>('POST', '/api/disks/automount', { json: { device, enable, target } }),
  /** Erases a drive or partition (confirm = its name), as job "disk-format". */
  formatDisk: (body: { device: string; fstype: FormatFS; label: string; confirm: string; mount: boolean }) =>
    request<{ job: string; target: string }>('POST', '/api/disks/format', { json: body }),
  ejectDisk: (device: string) => request<void>('POST', '/api/disks/eject', { json: { device } }),
  storage: () => request<StorageInfo>('GET', '/api/storage'),
  zfs: () => request<ZfsInfo>('GET', '/api/zfs'),
  installZfs: () => request<{ job: string }>('POST', '/api/zfs/install'),
  importPool: (id: string, name: string, readOnly: boolean) => request<{ job: string }>('POST', '/api/zfs/import', { json: { id, name, readOnly } }),
  poolReadWrite: (pool: string) => request<{ job: string }>('POST', `/api/zfs/${encodeURIComponent(pool)}/readwrite`),
  scrubPool: (pool: string, stop = false) => request<void>('POST', `/api/zfs/${encodeURIComponent(pool)}/scrub`, { json: { stop } }),
  unlockDataset: (pool: string, dataset: string, key: string) =>
    request<{ log: string[] }>('POST', `/api/zfs/${encodeURIComponent(pool)}/unlock`, { json: { dataset, key } }),
  poolSnapshots: (pool: string) => request<{ snapshots: ZfsSnapshot[]; total: number }>('GET', `/api/zfs/${encodeURIComponent(pool)}/snapshots`),
  snapshotPool: (pool: string) => request<{ snapshot: string }>('POST', `/api/zfs/${encodeURIComponent(pool)}/snapshots`),
  setPoolAuto: (pool: string, auto: { daily: boolean; keep: number }) => request<void>('PUT', `/api/zfs/${encodeURIComponent(pool)}/auto`, { json: auto }),
  trueNasApps: (pool: string) => request<TrueNasApp[]>('GET', `/api/zfs/${encodeURIComponent(pool)}/truenas-apps`),
  mergeStorage: (name: string, branches: string[]) => request<void>('POST', '/api/storage/merge', { json: { name, branches } }),
  unmergeStorage: (name: string) => request<void>('DELETE', `/api/storage/merge/${encodeURIComponent(name)}`),
  installMergerfs: () => request<{ job: string }>('POST', '/api/storage/mergerfs'),
  setUsbAutomount: (enable: boolean) => request<void>('PUT', '/api/storage/usb', { json: { enable } }),
  cloud: () => request<CloudInfo>('GET', '/api/cloud'),
  /** Remux: whether ffmpeg is there, what it can make, and the conversion queue. */
  convertInfo: () => request<ConvertInfo>('GET', '/api/convert'),
  probeMedia: (path: string) => request<MediaProbe>('GET', `/api/convert/probe${query({ path })}`),
  startConvert: (body: ConvertRequest) => request<ConvertTask>('POST', '/api/convert', { json: body }),
  /** Cancels a queued or running conversion, or removes a finished one from the list. */
  cancelConvert: (id: string) => request<void>('DELETE', `/api/convert/tasks/${encodeURIComponent(id)}`),
  clearConverts: () => request<void>('DELETE', '/api/convert/tasks'),
  /** apt-get install ffmpeg, as job "apt". */
  installFFmpeg: () => request<{ job: string }>('POST', '/api/convert/ffmpeg'),
  /** The command book: which of these programs exist, the apps, saved commands, shell history. */
  commandsInfo: (tools: string[]) => request<CommandsInfo>('GET', `/api/commands${query({ tools: tools.join(',') })}`),
  saveCommandBook: (book: CommandBook) => request<void>('PUT', '/api/commands/book', { json: book }),
  /** Where a video was left off (0 when it wasn't, or was watched to the end). */
  mediaPosition: (path: string) => request<{ position: number; duration: number }>('GET', `/api/media/position${query({ path })}`),
  /** A video's size and length, and the smaller sizes it can be played at. */
  playbackInfo: (path: string) => request<PlaybackInfo>('GET', `/api/media/probe${query({ path })}`),
  /** The video converted to a smaller size (its shorter side) as it plays, from start seconds. */
  transcodeUrl: (path: string, height: number, start: number) => `/api/media/transcode${query({ path, height: String(height), start: start.toFixed(2) })}`,
  /** Remembers where a video is; position 0 forgets it. */
  saveMediaPosition: (path: string, position: number, duration: number) =>
    request<void>('PUT', '/api/media/position', { json: { path, position, duration } }),
  /** Ad blocking for the whole home: AdGuard Home, set up and run by the server. */
  adblock: () => request<AdblockStatus>('GET', '/api/adblock'),
  installAdblock: () => request<void>('POST', '/api/adblock/install'),
  /** Blocking on, off, or off for some minutes. */
  setAdblock: (enabled: boolean, minutes = 0) => request<void>('POST', '/api/adblock/protection', { json: { enabled, minutes } }),
  allowDomain: (domain: string) => request<void>('POST', '/api/adblock/allow', { json: { domain } }),
  blockDomainAgain: (domain: string) => request<void>('DELETE', `/api/adblock/allow${query({ domain })}`),
  /** Asks the server's DNS for an ad domain: is it blocked? */
  testAdblock: () => request<{ answered: boolean; blocked: boolean; error?: string }>('POST', '/api/adblock/test'),
  removeAdblock: () => request<void>('DELETE', '/api/adblock'),
  /** Switches an extra block list on or off. */
  setAdblockList: (id: string, enabled: boolean) => request<void>('POST', '/api/adblock/list', { json: { id, enabled } }),
  /** Devices: the other computers, and the remote desktop engine that shows their screens. */
  devices: () => request<{ devices: Device[]; engine: RemoteEngine }>('GET', '/api/devices'),
  createDevice: (body: DeviceInput) => request<Device>('POST', '/api/devices', { json: body }),
  updateDevice: (id: string, body: DeviceInput) => request<Device>('PUT', `/api/devices/${encodeURIComponent(id)}`, { json: body }),
  deleteDevice: (id: string) => request<void>('DELETE', `/api/devices/${encodeURIComponent(id)}`),
  /** Which devices are on, and which have their screen sharing on (takes a second or so). */
  deviceStatus: () => request<Record<string, DeviceStatus>>('GET', '/api/devices/status'),
  wakeDevice: (id: string) => request<void>('POST', `/api/devices/${encodeURIComponent(id)}/wake`),
  /** Sweeps the local network for computers (about ten seconds). */
  discoverDevices: () => request<FoundDevice[]>('GET', '/api/devices/discover'),
  routers: () => request<RoutersInfo>('GET', '/api/routers'),
  /** Looks for routers, access points and smart plugs on the network (takes a few seconds). */
  findRouters: () => request<RouterSearch>('GET', '/api/routers/find'),
  saveRouter: (r: RouterInput, id?: string) =>
    request<{ id: string }>(id ? 'PUT' : 'POST', id ? `/api/routers/${encodeURIComponent(id)}` : '/api/routers', { json: r }),
  deleteRouter: (id: string) => request<void>('DELETE', `/api/routers/${encodeURIComponent(id)}`),
  /** Checks the restart sign-in without restarting: of the saved router, or of the form (id "new" before it's saved). */
  testRouter: (id: string, form?: RouterInput) =>
    request<{ message: string }>('POST', `/api/routers/${encodeURIComponent(id)}/test`, form ? { json: form } : {}),
  restartRouter: (id: string) => request<void>('POST', `/api/routers/${encodeURIComponent(id)}/restart`),
  /** Speed Test: the settings, the test running and the results of a range (none without one). */
  speedTest: (range?: SpeedRange) => request<SpeedInfo>('GET', `/api/speedtest${query(range ? { range } : {})}`),
  runSpeedTest: () => request<void>('POST', '/api/speedtest/run'),
  stopSpeedTest: () => request<void>('POST', '/api/speedtest/stop'),
  saveSpeedConfig: (config: SpeedConfig) => request<void>('PUT', '/api/speedtest/config', { json: config }),
  /** Downloads Ookla's Speedtest CLI (its license accepted) and makes it the provider. */
  installOokla: () => request<void>('POST', '/api/speedtest/ookla', { json: { accept: true } }),
  removeOokla: () => request<void>('DELETE', '/api/speedtest/ookla'),
  ooklaServers: () => request<OoklaServer[]>('GET', '/api/speedtest/servers'),
  clearSpeedResults: () => request<void>('DELETE', '/api/speedtest/results'),
  /** Every result as CSV. */
  speedExportUrl: () => '/api/speedtest/export',
  /** A switched-on device's MAC address, from its IP. */
  lookupMac: (host: string) => request<{ mac: string }>('GET', `/api/devices/mac${query({ host })}`),
  /** Downloads and starts the remote desktop engine in the background. */
  installRemoteEngine: () => request<void>('POST', '/api/devices/engine'),
  /** WebSocket URL for a device's screen (Guacamole protocol), or null without a server. */
  remoteUrl: (id: string): string | null => {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
    return `${scheme}://${location.host}/ws/remote/${encodeURIComponent(id)}`
  },
  hardware: () => request<HardwareInfo>('GET', '/api/system/hardware'),
  history: (range: HistoryRange) => request<HistoryData>('GET', `/api/system/history${query({ range })}`),
  appHealth: () => request<AppHealth[]>('GET', '/api/health'),
  movePreview: (id: string) => request<MovePreview>('GET', `/api/apps/${encodeURIComponent(id)}/move`),
  moveToDocker: (id: string) => request<{ job: string }>('POST', `/api/apps/${encodeURIComponent(id)}/move`),
  movedApps: () => request<MovedApp[]>('GET', '/api/moved'),
  moveBack: (project: string) => request<{ job: string }>('POST', `/api/moved/${encodeURIComponent(project)}/back`),
  setAutoRestart: (id: string, autoRestart: boolean) => request<void>('PUT', `/api/health/${encodeURIComponent(id)}`, { json: { autoRestart } }),
  startupApps: () => request<StartupApp[]>('GET', '/api/startup'),
  setStartupApp: (id: string, enabled: boolean) => request<void>('PUT', `/api/startup/${encodeURIComponent(id)}`, { json: { enabled } }),
  releaseStatus: (refresh = false) => request<ReleaseStatus>('GET', `/api/system/release${refresh ? '?refresh=1' : ''}`),
  /** Downloads the newest release, checks it and restarts the server into it (job "self-update"). */
  installRelease: () => request<{ job: string }>('POST', '/api/system/release/install'),
  /** Starts a browser sign-in; open url, then pass the page's address to addCloud as redirect. */
  cloudSignIn: (type: string) => request<{ session: string; url: string }>('POST', '/api/cloud/auth', { json: { type } }),
  addCloud: (body: { name: string; type: string; params?: Record<string, string>; session?: string; redirect?: string }) =>
    request<void>('POST', '/api/cloud', { json: body }),
  cloudAction: (name: string, action: 'mount' | 'unmount' | 'restart') =>
    request<void>('POST', `/api/cloud/${encodeURIComponent(name)}/${action}`),
  removeCloud: (name: string) => request<void>('DELETE', `/api/cloud/${encodeURIComponent(name)}`),
  diskUsage: (path: string, fresh = false) =>
    request<DiskUsage>('GET', `/api/disks/usage${query(fresh ? { path, fresh: '1' } : { path })}`),

  interfaces: () => request<NetInterface[]>('GET', '/api/network/interfaces'),
  netTool: (tool: 'ping' | 'traceroute', host: string, count = 4) =>
    request<{ output: string; ok: boolean }>('POST', '/api/network/tool', { json: { tool, host, count } }),
  dnsLookup: (name: string) =>
    request<{ name: string; records: Record<string, string[]>; resolvers: string[] }>('GET', `/api/network/dns${query({ name })}`),
  connections: () => request<NetConnection[]>('GET', '/api/network/connections'),
  firewall: () => request<{ enabled: boolean; rules: FirewallRule[] }>('GET', '/api/firewall'),
  changeFirewall: (change: { op: 'enable' | 'disable' | 'add' | 'delete'; action?: string; port?: string; protocol?: string; from?: string; number?: number }) =>
    request<void>('POST', '/api/firewall', { json: change }),

  cron: () => request<{ crontabs: Crontab[]; timers: SystemTimer[] }>('GET', '/api/cron'),
  saveCron: (tab: Crontab) => request<void>('PUT', `/api/cron/${encodeURIComponent(tab.user)}`, { json: tab }),
  runCron: (user: string, command: string) => request<{ output: string; exit: number }>('POST', '/api/cron/run', { json: { user, command } }),

  accounts: () => request<{ users: SystemAccount[]; groups: SystemGroup[] }>('GET', '/api/users'),
  createAccount: (account: { name: string; fullName: string; password: string; admin: boolean }) =>
    request<void>('POST', '/api/users', { json: account }),
  changeAccount: (name: string, change: { action: string; password?: string; admin?: boolean; group?: string; fullName?: string }) =>
    request<void>('POST', `/api/users/${encodeURIComponent(name)}`, { json: change }),
  deleteAccount: (name: string, removeHome: boolean) =>
    request<void>('DELETE', `/api/users/${encodeURIComponent(name)}${removeHome ? '?removeHome=1' : ''}`),

  smbInfo: () => request<SmbInfo>('GET', '/api/smb'),
  smbStatus: () => request<{ sessions: SmbSession[]; openFiles?: number }>('GET', '/api/smb/status'),
  restartSmb: () => request<void>('POST', '/api/smb/restart'),
  /** Creates a share, or updates the one called editing. */
  saveShare: (spec: SmbShareSpec, editing?: string) =>
    editing
      ? request<void>('PUT', `/api/smb/shares/${encodeURIComponent(editing)}`, { json: spec })
      : request<void>('POST', '/api/smb/shares', { json: spec }),
  deleteShare: (name: string) => request<void>('DELETE', `/api/smb/shares/${encodeURIComponent(name)}`),
  addSmbUser: (name: string, password: string) => request<void>('POST', '/api/smb/users', { json: { name, password } }),
  smbUserAction: (name: string, action: 'password' | 'enable' | 'disable' | 'remove', password?: string) =>
    request<void>('POST', `/api/smb/users/${encodeURIComponent(name)}/${action}`, password ? { json: { password } } : {}),
  /** SIGTERM, or SIGKILL with force. */
  killProcess: (pid: number, force = false) =>
    request<void>('POST', `/api/processes/${pid}/kill${force ? '?force=1' : ''}`),

  listWallpapers: () => request<WallpaperImage[]>('GET', '/api/wallpapers'),
  /** The wallpaper in use, the same on every device (readable before signing in, for the lock screen). */
  desktopLook: () => request<DesktopLook>('GET', '/api/desktop'),
  saveDesktopLook: (look: Omit<DesktopLook, 'updated'>) => request<DesktopLook>('PUT', '/api/desktop', { json: look }),
  serverPort: () => request<ServerPort>('GET', '/api/server/port'),
  /** firewall: "allowed" when ufw is on and the port was opened in it, "failed", or "". */
  setServerPort: (port: number, keepOld: boolean) =>
    request<{ port: number; firewall: string }>('PUT', '/api/server/port', { json: { port, keepOld } }),
  uploadWallpaper: (image: Blob) => {
    const form = new FormData()
    form.append('file', image, 'wallpaper')
    return request<WallpaperImage>('POST', '/api/wallpapers', { body: form })
  },
  /** Copies an image from the file manager into the wallpapers. */
  wallpaperFromFile: (path: string) => request<WallpaperImage>('POST', '/api/wallpapers/from-file', { json: { path } }),
  deleteWallpaper: (name: string) => request<void>('DELETE', `/api/wallpapers/${encodeURIComponent(name)}`),

  listFiles: (path: string) => request<FileEntry[]>('GET', `/api/files${query({ path })}`),
  createFolder: async (path: string) => (await request<{ name: string }>('POST', '/api/files/folders', { json: { path } })).name,
  createFile: async (path: string) => (await request<{ name: string }>('POST', '/api/files', { json: { path } })).name,
  renameEntry: (path: string, from: string, to: string) =>
    request<void>('POST', '/api/files/rename', { json: { path, from, to } }),
  /** Copies (or with move, moves) paths into the folder to; resolves to the names they got there. */
  copyEntries: async (paths: string[], to: string, move = false) =>
    (await request<{ names: string[] }>('POST', '/api/files/copy', { json: { paths, to, move } })).names,
  deleteEntry: (path: string, name: string) => request<void>('DELETE', `/api/files${query({ path, name })}`),
  backups: () => request<BackupsInfo>('GET', '/api/backups'),
  installBackups: () => request<{ job: string }>('POST', '/api/backups/install'),
  recoveryKey: async () => (await request<{ key: string }>('GET', '/api/backups/key')).key,
  setRecoveryKey: (key: string) => request<void>('PUT', '/api/backups/key', { json: { key } }),
  backupDestinations: () => request<BackupDestination[]>('GET', '/api/backups/destinations'),
  backupApps: () => request<BackupApp[]>('GET', '/api/backups/apps'),
  createBackup: (plan: BackupPlanSettings) => request<BackupPlan>('POST', '/api/backups', { json: plan }),
  updateBackup: (id: string, plan: BackupPlanSettings) => request<BackupPlan>('PUT', `/api/backups/${id}`, { json: plan }),
  deleteBackup: (id: string) => request<void>('DELETE', `/api/backups/${id}`),
  runBackup: (id: string) => request<{ job: string }>('POST', `/api/backups/${id}/run`),
  stopBackup: (id: string) => request<void>('POST', `/api/backups/${id}/stop`),
  backupVersions: (id: string) => request<BackupVersion[]>('GET', `/api/backups/${id}/versions`),
  backupFiles: (id: string, version: string, path = '') =>
    request<BackupFile[]>('GET', `/api/backups/${id}/versions/${version}/files${query({ path })}`),
  /** Restores paths from a version; to = '' puts them back where they came from. */
  restoreBackup: (id: string, body: { version: string; paths: string[]; to: string }) => request<{ job: string }>('POST', `/api/backups/${id}/restore`, { json: body }),
  mediaTools: () => request<MediaTools>('GET', '/api/media-tools'),
  /** Installs or updates the tools; galleryDev switches gallery-dl to its development version or back. */
  installMediaTools: (opts?: { galleryDev?: boolean }) => request<{ job: string }>('POST', '/api/media-tools/install', opts ? { json: opts } : {}),
  downloads: () => request<Downloads>('GET', '/api/downloads'),
  addDownloads: (body: { urls: string[]; mode: DownloadMode; quality: string; playlist: boolean; folder: string; device: boolean }) =>
    request<DownloadItem[]>('POST', '/api/downloads', { json: body }),
  /** Lists a profile, channel or playlist; with `list`, its next page too. */
  browseDownloads: (body: { url: string; tab?: string; list?: string }) => request<BrowseList>('POST', '/api/downloads/browse', { json: body }),
  /** An entry's thumbnail, or the profile's picture. */
  browseThumbUrl: (list: string, index: number | 'avatar') => `/api/downloads/browse/${list}/thumb/${index}`,
  pickDownloads: (list: string, body: { picks: number[]; mode: DownloadMode; quality: string; device: boolean }) =>
    request<DownloadItem[]>('POST', `/api/downloads/browse/${list}/pick`, { json: body }),
  /** A finished download's file, or a zip of its files, to save on this device. */
  downloadFileUrl: (id: string) => `/api/downloads/${id}/file`,
  downloadAction: (id: string, action: 'cancel' | 'retry') => request<void>('POST', `/api/downloads/${id}/${action}`),
  removeDownload: (id: string, files = false) => request<void>('DELETE', `/api/downloads/${id}${files ? '?files=1' : ''}`),
  clearDownloads: () => request<void>('DELETE', '/api/downloads'),
  setDownloadFolder: (folder: string) => request<void>('PUT', '/api/downloads/settings', { json: { folder } }),
  /** Adds a cookies.txt's cookies, only these sites' if given; says which sites it had. */
  setDownloadCookies: (text: string, sites?: string[]) =>
    request<{ sites: string[] }>('PUT', `/api/downloads/cookies${sites ? query({ site: sites.join(',') }) : ''}`, { body: text, headers: { 'Content-Type': 'text/plain' } }),
  /** Asks the site who the saved cookies sign in as (Instagram only). */
  checkDownloadCookies: (site: string) => request<{ ok: boolean; user?: string; message?: string }>('POST', `/api/downloads/cookies/check${query({ site })}`),
  /** Removes these sites' cookies, or all of them. */
  removeDownloadCookies: (sites?: string[]) => request<void>('DELETE', `/api/downloads/cookies${sites ? query({ site: sites.join(',') }) : ''}`),
  recorder: () => request<Recorder>('GET', '/api/recorder'),
  addChannel: (body: { url: string; name: string; quality: string; auto: boolean; keepDays: number }) => request<RecChannel>('POST', '/api/recorder/channels', { json: body }),
  updateChannel: (id: string, body: { url: string; name: string; quality: string; auto: boolean; keepDays: number }) =>
    request<void>('PUT', `/api/recorder/channels/${id}`, { json: body }),
  deleteChannel: (id: string) => request<void>('DELETE', `/api/recorder/channels/${id}`),
  channelAction: (id: string, action: 'record' | 'stop' | 'check') => request<void>('POST', `/api/recorder/channels/${id}/${action}`),
  deleteRecording: (id: string, files = false) => request<void>('DELETE', `/api/recorder/recordings/${id}${files ? '?files=1' : ''}`),
  setRecorderFolder: (folder: string) => request<void>('PUT', '/api/recorder/settings', { json: { folder } }),
  shareLinks: () => request<ShareLinks>('GET', '/api/links'),
  createShareLink: (body: { path: string; upload: boolean; hours: number; password: string }) => request<ShareLink>('POST', '/api/links', { json: body }),
  deleteShareLink: (id: string) => request<void>('DELETE', `/api/links/${encodeURIComponent(id)}`),
  setShareLinkBase: (baseUrl: string) => request<void>('PUT', '/api/links/settings', { json: { baseUrl } }),
  trash: () => request<TrashItem[]>('GET', '/api/trash'),
  moveToTrash: (paths: string[]) => request<void>('POST', '/api/trash', { json: { paths } }),
  /** Puts items back where they came from; resolves to their paths there. */
  putBack: (ids: string[]) => request<string[]>('POST', '/api/trash/restore', { json: { ids } }),
  deleteFromTrash: (id: string) => request<void>('DELETE', `/api/trash/${encodeURIComponent(id)}`),
  emptyTrash: () => request<void>('DELETE', '/api/trash'),
  fileTags: () => request<Record<string, TagColor[]>>('GET', '/api/files/tags'),
  setFileTags: (paths: string[], tags: TagColor[]) => request<void>('PUT', '/api/files/tags', { json: { paths, tags } }),
  taggedFiles: (tag: TagColor) => request<FileEntry[]>('GET', `/api/files/tagged${query({ tag })}`),
  recentFiles: () => request<FileEntry[]>('GET', '/api/files/recents'),
  addRecentFile: (path: string) => request<void>('POST', '/api/files/recents', { json: { path } }),
  readFile: (path: string) => request<string>('GET', `/api/files/content${query({ path })}`, { text: true }),
  writeFile: (path: string, text: string) =>
    request<void>('PUT', `/api/files/content${query({ path })}`, {
      body: text,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    }),
  /** URL that streams a file (with seeking), for images, video and audio; download forces a save. */
  rawFileUrl: (path: string, download = false) => `/api/files/raw${query(download ? { path, download: '1' } : { path })}`,
  /** A small JPEG preview of a photo or video, or null when there's no server. version changes with the file. */
  /** Get Info: size, dates, owner, permissions, the drive, and media details. */
  fileInfo: (path: string) => request<FileDetails>('GET', `/api/files/info${query({ path })}`),
  thumbUrl: (path: string, version: string): string | null => `/api/files/thumb${query({ path, v: version })}`,
  listTree: (path: string) => request<string[]>('GET', `/api/files/tree${query({ path })}`),
  searchFiles: (q: string, root = '/DATA') => request<SearchMatch[]>('GET', `/api/files/search${query({ q, path: root })}`),
  /** Uploads one file into dir (or dir/rel for folder uploads); resolves to its final name. */
  uploadFile: (dir: string, file: File, options: UploadOptions = {}) =>
    new Promise<string>((resolve, reject) => {
      // XHR rather than fetch: only XHR reports upload progress.
      const xhr = new XMLHttpRequest()
      xhr.open('POST', `/api/files/upload${query(options.rel ? { path: dir, rel: options.rel } : { path: dir })}`)
      xhr.upload.onprogress = e => options.onProgress?.(e.loaded, e.total)
      xhr.onload = () => {
        if (xhr.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT))
        let data: { name?: string; error?: string } = {}
        try {
          data = JSON.parse(xhr.responseText)
        } catch {
          // Not JSON.
        }
        if (xhr.status >= 200 && xhr.status < 300) resolve(data.name ?? file.name)
        else reject(new ApiError(data.error ?? (xhr.statusText || `Upload failed (${xhr.status})`), xhr.status))
      }
      xhr.onerror = () => reject(new Error(`Couldn’t upload ${file.name}: the connection failed.`))
      xhr.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'))
      options.signal?.addEventListener('abort', () => xhr.abort())
      const form = new FormData()
      form.append('file', file)
      xhr.send(form)
    }),
  /** Creates dir/rel (for empty folders in an uploaded folder). */
  makeFolders: (dir: string, rel: string) =>
    request<void>('POST', `/api/files/upload${query({ path: dir, rel, mkdir: '1' })}`),

  /** A shell inside one of an app's containers (docker exec). */
  appTerminalUrl: (id: string, container: string, cols: number, rows: number): string | null => {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
    return `${scheme}://${location.host}/ws/apps/${encodeURIComponent(id)}/terminal${query({ container, cols: String(cols), rows: String(rows) })}`
  },
  /** WebSocket URL for a terminal session, or null when there is no server to connect to. */
  terminalUrl: (cols: number, rows: number): string | null => {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
    return `${scheme}://${location.host}/ws/terminal${query({ cols: String(cols), rows: String(rows) })}`
  },
}

export type Api = typeof httpApi
