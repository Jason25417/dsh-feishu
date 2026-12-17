/**
 * Client (browser) half of `@aiwayds/dsh-feishu` — the plugin settings page
 * (0.23.1).
 *
 * The host half runs the Lark bot and serves five routes at
 * `/api/feishu/{status,unbind,reconnect,config/write,upgrade}` (see
 * src/panel-rpc.ts). This artifact claims three slots:
 *
 *   1. `sidebar.panellist` — a first-class settings entry beside the plugins
 *      (id `dsh-feishu`, order 20), registered ALWAYS unless the live
 *      `navbarEntry` value is exactly `hide` (`show` and `auto` both
 *      register; a failed read fails OPEN). The decision re-evaluates at
 *      runtime from the ConfigForm snapshot, inside a disposer this file
 *      owns through `ctx.effect`.
 *   2. `main` keyed `dsh-feishu` — the standalone settings page.
 *   3. `plugins.row.config` under `<package>#<row id>`
 *      (`@aiwayds/dsh-feishu#dsh-feishu`, the entry id the bundle patch
 *      declares) — the SAME page component, so the Plugins page's
 *      "Configure" control and the sidebar entry render one surface.
 *
 * The page renders, in order: a header with a right-aligned version area
 * (current version, latest version, 「检查更新」/「升级」 — one automatic check
 * on mount, never a poll), the connection card (WS state, reconnect
 * attempts, last error, next reconnect time, bound session, last chat), the
 * grouped configuration section (volatile hot-apply keys through the host
 * settings form; identity keys through `feishu/config/write`; plaintext
 * credential keys read-only with a warning), the credentials section, and
 * the actions section.
 *
 * Mount mechanism: the host client-module scan admits this package because
 * package.json declares `dsh.client.platform: "web"` + `exports["./client"]`;
 * the browser module table evaluates this artifact as a CLASSIC script
 * registering a lazy factory with `window.__ModuleLoader__.load`. React is a
 * host singleton (`require('react')`). NO Harness Client package is
 * required — every control is a native element styled with `--dsw-alias-*`
 * theme tokens only.
 */
void (function feishuPanel() {
  /** Package name; also the id this Client artifact registers its factory under. */
  const PACKAGE = '@aiwayds/dsh-feishu'
  /** Sidebar entry id and keyed `main` panel key for the standalone settings page. */
  const PANEL_ID = 'dsh-feishu'
  /** `plugins.row.config` key: `<package name>#<row id>` (bundle patch entry id). */
  const ROW_KEY = `${PACKAGE}#dsh-feishu`
  /** Locale dictionary namespace owned by this page. */
  const NS = 'dshFeishuPanel'
  /** RPC namespace the host half serves (src/panel-rpc.ts PANEL_API_PREFIX). */
  const RPC_NAMESPACE = 'feishu'
  /** Credentials refs this page manages when the row config names none. */
  const DEFAULT_APP_ID_REF = 'DSH_FEISHU_APP_ID'
  const DEFAULT_APP_SECRET_REF = 'DSH_FEISHU_APP_SECRET'
  /** Host credentials-service ref grammar (mirrors src/config.ts REF_NAME_PATTERN). */
  const REF_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

  const loader = globalThis.__ModuleLoader__
  if (loader === undefined) return

  /**
   * The twelve volatile keys: written through the host settings form
   * (`props.formSource`), hot-applied, no restart.
   */
  const VOLATILE_KEYS = [
    'statusIntervalMs', 'bodySegmentChars', 'resumeListStyle', 'btwContextMessages',
    'backgroundPush', 'roundButtons', 'toolDetail', 'askRace', 'askRouterTakeover',
    'foreignAskAnswer', 'askTimeoutMs',
    'navbarEntry',
  ]
  /** The six identity keys: written through `feishu/config/write` (bot reconnects). */
  const IDENTITY_KEYS = ['mode', 'domain', 'stateScope', 'operators', 'appIdRef', 'appSecretRef']
  /** Plaintext credential keys: rendered read-only, never writable from this page. */
  const PLAINTEXT_KEYS = ['appId', 'appSecret']
  /** Every config key this page shows — each has a `<key>` label and an `explain_<key>`. */
  const CONFIG_KEYS = [...VOLATILE_KEYS, ...IDENTITY_KEYS, ...PLAINTEXT_KEYS]

  /** Simplified Chinese copy. */
  const zh = {
    summary: '飞书机器人未激活或待配置',
    summaryArmed: '飞书机器人已激活（{domain}）',
    summaryDormant: '飞书机器人未激活（{domain}）',
    panel: '飞书机器人',
    pageTitle: '飞书机器人',
    sectionUnavailable: '该区块在当前宿主不可用：',
    // ── header / version ────────────────────────────────────────────────
    currentVersion: '当前版本',
    latestVersion: '最新版本',
    checkUpdate: '检查更新',
    checking: '检查中…',
    upToDate: '已是最新',
    updateAvailable: '有新版本',
    upgrade: '升级',
    upgradeConfirm: '确认升级',
    upgradeCancel: '取消',
    upgrading: '升级中…',
    upgraded: '已升级到 {version}，重启 dsh 后生效',
    checkFailed: '检查更新失败：',
    upgradeFailed: '升级失败：',
    retry: '重试',
    // ── connection ─────────────────────────────────────────────────────
    sectionConnection: '连接状态',
    connState: '长连接',
    conn_idle: '未连接',
    conn_connecting: '连接中',
    conn_connected: '已连接',
    conn_reconnecting: '重连中',
    conn_failed: '连接失败',
    conn_unknown: '未知',
    connAttempts: '重连次数',
    connLastError: '最近错误',
    connNextConnect: '下次重连',
    connLastConnect: '上次连接',
    connSince: '状态开始于',
    connNone: '（无）',
    boundSession: '绑定会话',
    boundNone: '（未绑定）',
    lastChat: '最近会话',
    // ── runtime ────────────────────────────────────────────────────────
    sectionRuntime: '运行状态',
    refresh: '刷新',
    refreshing: '读取中…',
    loadFailed: '读取运行状态失败：',
    armedYes: '已激活',
    armedNo: '未激活',
    domain: '域名',
    pairingMode: '配对模式',
    pairingModeOn: '开启（首个私聊者点卡成为管理员）',
    pairingModeOff: '关闭',
    operators: '管理员 open_id 名单',
    operatorsConfig: '配置',
    operatorsPaired: '已配对',
    operatorsEnv: '环境变量',
    operatorsEffective: '生效并集',
    operatorsEmpty: '（空）',
    credentials: '应用凭据',
    credentialSet: '已配置',
    credentialUnset: '未配置',
    credentialSource: '来源',
    stateScopeRow: '运行态作用域',
    configuredYes: '已配置',
    configuredNo: '未配置',
    rpcUnavailable: '宿主未提供 connection.rpc，无法读取状态。',
    // ── config ─────────────────────────────────────────────────────────
    sectionConfig: '配置',
    groupVolatile: '运行参数（改完即生效，无需重启）',
    groupIdentity: '身份与接入（写入后会重连机器人）',
    groupReadOnly: '明文凭据（只读）',
    configUnavailable: '宿主未提供可写表单（重启 dsh 后本插件才有可写字段）。',
    identityUnavailable: '宿主未提供 connection.rpc，身份配置不可写。',
    readonlyWarning: '明文凭据只用于本地测试；请改用下方「应用凭据」写入凭据服务，本页不提供修改。',
    readonlyValue: '（已设置，本页不显示明文）',
    readonlyUnset: '（未设置）',
    reconnectBadge: '会重连机器人',
    operatorsHint: '每行一个 open_id；保存时去除首尾空格并丢弃空行。',
    operatorsSave: '保存名单',
    refHint: '凭据服务引用名，例如 DSH_FEISHU_APP_ID。',
    refInvalid: '引用名只能由字母、数字、下划线组成，且不能以数字开头。',
    invalidNumber: '请输入数字',
    invalidRange: '必须在 {min} 到 {max} 之间',
    saving: '保存中…',
    saved: '已保存',
    saveFailed: '保存失败',
    configStatusConflict: '已被其他端修改，请重试',
    // ── credentials / actions ──────────────────────────────────────────
    sectionCredentials: '应用凭据（写入凭据服务，不落配置文件）',
    appIdLabel: 'App ID',
    appSecretLabel: 'App Secret',
    credentialHint: '写入凭据文件的 {ref}；留空表示保持当前值。',
    keySet: '已配置',
    keyUnset: '未配置',
    save: '保存',
    savingKey: '写入中…',
    clear: '清除',
    clearConfirm: '确认清除',
    clearCancel: '取消',
    cleared: '已清除',
    sectionActions: '动作',
    unbind: '解绑当前会话',
    unbindConfirm: '确认解绑',
    unbindDone: '已解绑',
    reconnect: '强制重连',
    reconnectConfirm: '确认重连',
    reconnectDone: '重连完成',
    actionFailed: '操作失败：',
    confirmHint: '再次点击以确认',
    on: '开',
    off: '关',
    // ── labels: one per config key ─────────────────────────────────────
    mode: '模式',
    stateScope: '运行态作用域',
    appIdRef: 'App ID 引用名',
    appSecretRef: 'App Secret 引用名',
    appId: 'App ID（明文）',
    appSecret: 'App Secret（明文）',
    statusIntervalMs: '状态卡刷新间隔（毫秒）',
    bodySegmentChars: '长文分段阈值（字符）',
    resumeListStyle: '/resume 列表样式',
    btwContextMessages: '/btw 上下文消息数',
    backgroundPush: '后台推送',
    roundButtons: '圆卡快捷按钮',
    toolDetail: '工具参数摘要',
    askRace: '抢答竞速（与桌面端）',
    askRouterTakeover: '接管未补丁 ask-router',
    foreignAskAnswer: '代答未绑定会话',
    askTimeoutMs: '提问超时提醒（毫秒）',
    navbarEntry: '导航栏配置入口',
    // ── explanations: one per config key ───────────────────────────────
    explain_mode: '关闭后插件完全不启动；开启后按下方凭据与管理员名单接入。',
    explain_domain: '选择飞书或 Lark 租户，域名不同则机器人接入的开放平台不同。',
    explain_operators: '允许控制机器人的 open_id 名单；留空则进入配对模式，由首个私聊者点卡成为管理员。',
    explain_stateScope: '运行态文件作用域：共享使用单个状态文件，隔离则每个 dsh profile 一份。',
    explain_appIdRef: '凭据服务中存放 App ID 的引用名。',
    explain_appSecretRef: '凭据服务中存放 App Secret 的引用名。',
    explain_appId: '明文 App ID，仅本地测试用；本页只读。',
    explain_appSecret: '明文 App Secret，仅本地测试用；本页只读。',
    explain_statusIntervalMs: '机器人状态卡刷新间隔，数值越小手机端看到的过程越实时，但消息也越多。',
    explain_bodySegmentChars: '单条回复超过该字符数时拆成多条发送，避免飞书截断。',
    explain_resumeListStyle: '/resume 列表的渲染方式：自动先试表格卡、失败回退列表，也可强制其中一种。',
    explain_btwContextMessages: '/btw 侧问时带入的最近对话消息条数，0 表示不带上下文。',
    explain_backgroundPush: '手机未绑定的会话完成后是否主动推送：关闭、仅定时任务、或全部。',
    explain_roundButtons: '圆卡上是否显示「停止」「继续」快捷按钮。',
    explain_toolDetail: '圆卡活动区是否展示工具调用参数摘要：关闭、一行摘要、或完整多行。',
    explain_askRace: '开启后手机端与桌面端同时抢答同一次提问；关闭则保持旧的手机端独占行为。',
    explain_askRouterTakeover: '宿主 ask-router 未打补丁时由本插件独立抢答，避免叠出第二张卡。',
    explain_foreignAskAnswer: '开启后手机也能回答其他会话的提问（卡片标注「未绑定 ·」）；默认关闭，仅提示无法代答。',
    explain_askTimeoutMs: '提问超过这个毫秒数仍未回答时补发一次提醒；0 表示关闭。原卡片始终可作答。',
    explain_navbarEntry: '左侧导航栏是否显示本页入口：自动与显示都显示，只有隐藏才移除。',
    // ── localized option labels ────────────────────────────────────────
    opt_auto: '自动',
    opt_show: '显示',
    opt_hide: '隐藏',
    opt_table: '表格',
    opt_list: '列表',
    opt_cron: '仅定时任务',
    opt_all: '全部',
    opt_brief: '一行摘要',
    opt_full: '完整',
    opt_on: '开',
    opt_off: '关',
    opt_feishu: '飞书',
    opt_lark: 'Lark',
    opt_shared: '共享',
    opt_isolated: '按 profile 隔离',
  }

  /** English copy (sentence case). */
  const en = {
    summary: 'Feishu bot is not armed or not configured',
    summaryArmed: 'Feishu bot armed ({domain})',
    summaryDormant: 'Feishu bot not armed ({domain})',
    panel: 'Feishu Bot',
    pageTitle: 'Feishu Bot',
    sectionUnavailable: 'This section is unavailable on this host: ',
    // ── header / version ────────────────────────────────────────────────
    currentVersion: 'Current version',
    latestVersion: 'Latest version',
    checkUpdate: 'Check for updates',
    checking: 'Checking…',
    upToDate: 'Up to date',
    updateAvailable: 'Update available',
    upgrade: 'Upgrade',
    upgradeConfirm: 'Confirm upgrade',
    upgradeCancel: 'Cancel',
    upgrading: 'Upgrading…',
    upgraded: 'Upgraded to {version}; restart dsh to apply',
    checkFailed: 'Update check failed: ',
    upgradeFailed: 'Upgrade failed: ',
    retry: 'Retry',
    // ── connection ─────────────────────────────────────────────────────
    sectionConnection: 'Connection',
    connState: 'WebSocket',
    conn_idle: 'Idle',
    conn_connecting: 'Connecting',
    conn_connected: 'Connected',
    conn_reconnecting: 'Reconnecting',
    conn_failed: 'Failed',
    conn_unknown: 'Unknown',
    connAttempts: 'Reconnect attempts',
    connLastError: 'Last error',
    connNextConnect: 'Next reconnect',
    connLastConnect: 'Last connect',
    connSince: 'State since',
    connNone: '(none)',
    boundSession: 'Bound session',
    boundNone: '(none)',
    lastChat: 'Last chat',
    // ── runtime ────────────────────────────────────────────────────────
    sectionRuntime: 'Runtime status',
    refresh: 'Refresh',
    refreshing: 'Reading…',
    loadFailed: 'Failed to read runtime status: ',
    armedYes: 'Armed',
    armedNo: 'Not armed',
    domain: 'Domain',
    pairingMode: 'Pairing mode',
    pairingModeOn: 'On (the first DM can claim admin)',
    pairingModeOff: 'Off',
    operators: 'Operator open_ids',
    operatorsConfig: 'Config',
    operatorsPaired: 'Paired',
    operatorsEnv: 'Env',
    operatorsEffective: 'Effective union',
    operatorsEmpty: '(empty)',
    credentials: 'App credentials',
    credentialSet: 'Configured',
    credentialUnset: 'Not configured',
    credentialSource: 'Source',
    stateScopeRow: 'State scope',
    configuredYes: 'Configured',
    configuredNo: 'Not configured',
    rpcUnavailable: 'The host serves no connection.rpc, so status cannot be read.',
    // ── config ─────────────────────────────────────────────────────────
    sectionConfig: 'Configuration',
    groupVolatile: 'Tunables (hot-applied, no restart)',
    groupIdentity: 'Identity and access (the bot reconnects on write)',
    groupReadOnly: 'Plaintext credentials (read-only)',
    configUnavailable: 'The host serves no writable form (restart dsh once so this plugin gains live fields).',
    identityUnavailable: 'The host serves no connection.rpc, so identity settings are not writable.',
    readonlyWarning: 'Plaintext credentials are for local tests only; write them through App credentials below. This page never edits them.',
    readonlyValue: '(set — never shown in plaintext here)',
    readonlyUnset: '(not set)',
    reconnectBadge: 'bot reconnects',
    operatorsHint: 'One open_id per line; lines are trimmed and empty lines dropped on save.',
    operatorsSave: 'Save list',
    refHint: 'Credential-service reference name, e.g. DSH_FEISHU_APP_ID.',
    refInvalid: 'A ref name may only contain letters, digits and underscores, and may not start with a digit.',
    invalidNumber: 'Enter a number',
    invalidRange: 'Must be between {min} and {max}',
    saving: 'Saving…',
    saved: 'Saved',
    saveFailed: 'Save failed',
    configStatusConflict: 'Changed elsewhere, retry',
    // ── credentials / actions ──────────────────────────────────────────
    sectionCredentials: 'App credentials (written to the credential service, never a config file)',
    appIdLabel: 'App ID',
    appSecretLabel: 'App Secret',
    credentialHint: 'Written to the credential file as {ref}; leave empty to keep the current value.',
    keySet: 'Configured',
    keyUnset: 'Not configured',
    save: 'Save',
    savingKey: 'Writing…',
    clear: 'Clear',
    clearConfirm: 'Confirm clear',
    clearCancel: 'Cancel',
    cleared: 'Cleared',
    sectionActions: 'Actions',
    unbind: 'Unbind the current session',
    unbindConfirm: 'Confirm unbind',
    unbindDone: 'Unbound',
    reconnect: 'Force reconnect',
    reconnectConfirm: 'Confirm reconnect',
    reconnectDone: 'Reconnected',
    actionFailed: 'Action failed: ',
    confirmHint: 'Click again to confirm',
    on: 'On',
    off: 'Off',
    // ── labels: one per config key ─────────────────────────────────────
    mode: 'Mode',
    stateScope: 'State scope',
    appIdRef: 'App ID ref',
    appSecretRef: 'App Secret ref',
    appId: 'App ID (plaintext)',
    appSecret: 'App Secret (plaintext)',
    statusIntervalMs: 'Status card beat (ms)',
    bodySegmentChars: 'Long-body segment threshold (chars)',
    resumeListStyle: '/resume list style',
    btwContextMessages: '/btw context messages',
    backgroundPush: 'Background push',
    roundButtons: 'Round-card quick actions',
    toolDetail: 'Tool-argument digest',
    askRace: 'Ask race (against the desktop)',
    askRouterTakeover: 'Take over unpatched ask-router',
    foreignAskAnswer: 'Answer unbound-session asks',
    askTimeoutMs: 'Ask timeout reminder (ms)',
    navbarEntry: 'Navbar config entry',
    // ── explanations: one per config key ───────────────────────────────
    explain_mode: 'Off disables the plugin entirely; on connects with the credentials and operators below.',
    explain_domain: 'Pick the Feishu or Lark tenant — the open platform the bot talks to differs.',
    explain_operators: 'open_ids allowed to drive the bot; empty means pairing mode, where the first DM claims admin.',
    explain_stateScope: 'State-file scope: shared keeps one state file, isolated keeps one per dsh profile.',
    explain_appIdRef: 'Reference name the credential service stores the App ID under.',
    explain_appSecretRef: 'Reference name the credential service stores the App Secret under.',
    explain_appId: 'Plaintext App ID, for local tests only; read-only here.',
    explain_appSecret: 'Plaintext App Secret, for local tests only; read-only here.',
    explain_statusIntervalMs: 'How often the bot refreshes its status card — smaller is more live on the phone but sends more messages.',
    explain_bodySegmentChars: 'Bodies longer than this are split into several messages so Feishu never truncates them.',
    explain_resumeListStyle: 'How /resume renders its list: auto tries the table card then falls back to a list, or force one.',
    explain_btwContextMessages: 'How many recent messages a /btw side call carries; 0 carries no context.',
    explain_backgroundPush: 'Whether sessions the phone is not bound to push on completion: off, cron only, or all.',
    explain_roundButtons: 'Whether the round cards show the Stop / Continue quick buttons.',
    explain_toolDetail: 'Whether the round card activity section shows tool arguments: off, a one-line digest, or full.',
    explain_askRace: 'On lets the phone and the desktop race for the same ask; off keeps the legacy phone-only behaviour.',
    explain_askRouterTakeover: 'Lets this plugin race on its own waterfall when the host ask-router is unpatched, so no second card stacks.',
    explain_foreignAskAnswer: 'On lets the phone also answer asks from other sessions (card labelled 未绑定 ·); off (default) only notifies that it cannot answer.',
    explain_askTimeoutMs: 'Send one reminder card after an ask has waited this many ms; 0 disables. The original card stays answerable.',
    explain_navbarEntry: 'Whether the sidebar shows this page: auto and show both show it, only hide removes it.',
    // ── localized option labels ────────────────────────────────────────
    opt_auto: 'Auto',
    opt_show: 'Show',
    opt_hide: 'Hide',
    opt_table: 'Table',
    opt_list: 'List',
    opt_cron: 'Cron only',
    opt_all: 'All',
    opt_brief: 'One-line digest',
    opt_full: 'Full',
    opt_on: 'On',
    opt_off: 'Off',
    opt_feishu: 'Feishu',
    opt_lark: 'Lark',
    opt_shared: 'Shared',
    opt_isolated: 'Per-profile',
  }

  /** Scoped stylesheet; text/borders read host theme tokens. */
  const CSS = `
.fsr-page{display:flex;flex-direction:column;gap:16px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}
/* The standalone main panel is a flex child of the host's bounded main
 * column. Without a constrained height the page grows past the viewport and
 * the host (overflow:hidden) clips its lower rows — the config forms below
 * the fold are unreachable. Bound it to the panel and scroll INSIDE it. The
 * Plugins row page keeps the plain fsr-page class (its own host scrolls). */
.fsr-page-standalone{box-sizing:border-box;flex:1 1 0%;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain}
.fsr-page-standalone>*{flex-shrink:0}
.fsr-header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.fsr-h1{margin:0;font-size:16px;font-weight:600}
.fsr-version{display:flex;flex-direction:column;align-items:flex-end;gap:4px}
.fsr-version-line{display:flex;gap:10px;align-items:center;flex-wrap:wrap;justify-content:flex-end}
.fsr-card{border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:8px;padding:12px 14px;display:flex;flex-direction:column;gap:8px;background:transparent}
.fsr-title{margin:0;font-size:13px;font-weight:600}
.fsr-group-title{margin:8px 0 2px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-tertiary)}
.fsr-grid{display:grid;grid-template-columns:max-content 1fr;gap:4px 14px;align-items:baseline}
.fsr-dt{color:var(--dsw-alias-label-tertiary)}
.fsr-dd{margin:0;word-break:break-all}
.fsr-list{margin:2px 0 0;padding-left:16px}
.fsr-badge{display:inline-block;margin-left:8px;padding:0 6px;border-radius:4px;font-size:11px;line-height:18px;border:1px solid var(--dsw-alias-border-l3,rgba(0,0,0,.15));color:var(--dsw-alias-label-tertiary)}
.fsr-chip{display:inline-block;padding:0 8px;border-radius:999px;font-size:12px;line-height:20px;border:1px solid var(--dsw-alias-border-l3,rgba(0,0,0,.15));color:inherit;background:transparent;font:inherit;cursor:pointer}
.fsr-ok{color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#0a7d33) 60%,var(--dsw-alias-label-primary,#0a7d33))}
.fsr-no{color:var(--dsw-alias-label-tertiary)}
.fsr-err{color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c5303c) 70%,var(--dsw-alias-label-primary,#c5303c));white-space:pre-wrap}
.fsr-warn{color:var(--dsw-alias-label-tertiary);font-size:12px}
.fsr-status{margin:0;color:var(--dsw-alias-label-tertiary)}
.fsr-row{display:flex;flex-direction:column;gap:4px;padding:6px 0;border-top:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.08))}
.fsr-row:first-of-type{border-top:none}
.fsr-label{font-weight:600}
.fsr-hint{color:var(--dsw-alias-label-tertiary);font-size:12px}
.fsr-field{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.fsr-input{flex:1;min-width:180px;padding:4px 8px;border:1px solid var(--dsw-alias-border-l3,rgba(0,0,0,.15));border-radius:6px;font:inherit;color:inherit;background:transparent}
.fsr-input[readonly],.fsr-input[disabled]{opacity:.6;cursor:default}
.fsr-textarea{flex:1;min-width:240px;min-height:72px;padding:4px 8px;border:1px solid var(--dsw-alias-border-l3,rgba(0,0,0,.15));border-radius:6px;font:inherit;color:inherit;background:transparent;resize:vertical}
.fsr-select{padding:4px 8px;border:1px solid var(--dsw-alias-border-l3,rgba(0,0,0,.15));border-radius:6px;font:inherit;color:inherit;background:transparent}
.fsr-btn{padding:4px 12px;border:1px solid var(--dsw-alias-border-l3,rgba(0,0,0,.15));border-radius:6px;font:inherit;cursor:pointer;color:inherit;background:transparent}
.fsr-btn[disabled]{opacity:.5;cursor:default}
.fsr-btn-primary{border-color:transparent;background:var(--dsw-alias-brand-primary,#4d6bfe);color:var(--dsw-alias-label-primary-foreground,#fff)}
.fsr-switch{display:inline-flex;align-items:center;gap:6px;padding:4px 12px;border:1px solid var(--dsw-alias-border-l3,rgba(0,0,0,.15));border-radius:999px;font:inherit;cursor:pointer;color:inherit;background:transparent}
.fsr-switch-on{border-color:var(--dsw-alias-brand-primary,#4d6bfe);color:var(--dsw-alias-brand-primary,#4d6bfe)}
.fsr-switch[disabled]{opacity:.5;cursor:default}
.fsr-actions{display:flex;gap:10px;flex-wrap:wrap}
.fsr-code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
`

  /** Format one {placeholders} template with positional args. */
  function formatOf(template, args) {
    let out = String(template)
    for (const [key, value] of Object.entries(args ?? {})) {
      out = out.replaceAll(`{${key}}`, String(value))
    }
    return out
  }

  /** One error message out of anything thrown. */
  function messageOf(error) {
    if (error === undefined || error === null) return ''
    if (typeof error === 'object' && typeof error.message === 'string') return error.message
    return String(error)
  }

  /** The credentials namespace, or a refusal a reader can act on. */
  function credentialsSeam(ctx) {
    const seam = ctx.remote === undefined ? undefined : ctx.remote.credentials
    if (seam === undefined ||
        typeof seam.describe !== 'function' ||
        typeof seam.set !== 'function' ||
        typeof seam.unset !== 'function') {
      throw new Error('ctx.remote.credentials is unavailable in this deployment')
    }
    return seam
  }

  /** A Remote refusal arrives as `{ok:false}` or as a throw; both raise. */
  function unwrap(result, method) {
    if (result === undefined || result === null || result.ok === undefined || result.ok === true) return result
    const message = messageOf(result.error) || `${method} was refused`
    throw new Error(message)
  }

  /** Read whether one reference currently holds a value (booleans only). */
  async function readCredential(ctx, ref) {
    const response = unwrap(await credentialsSeam(ctx).describe([ref]), 'credentials.describe')
    const view = response === undefined || response.value === undefined ? undefined : response.value[ref]
    return {
      configured: view !== undefined && view.configured === true,
      writable: !(view !== undefined && view.writable === false),
    }
  }

  /** Read a ConfigForm snapshot without ever throwing. */
  function readSnapshot(source) {
    if (source === undefined || source === null || typeof source.getSnapshot !== 'function') return undefined
    try {
      return source.getSnapshot()
    } catch {
      return undefined
    }
  }

  /** dsh-settings projects only volatile keys: identity values come from `status`. */
  function statusValueOf(status, key) {
    if (status === null || typeof status !== 'object') return undefined
    switch (key) {
      case 'mode': return status.mode
      case 'domain': return status.domain
      case 'stateScope': return status.stateScope
      case 'operators': return Array.isArray(status.operators?.effective)
        ? status.operators.effective
        : Array.isArray(status.operators?.config) ? status.operators.config : undefined
      case 'appIdRef': return status.credentials?.appIdRef
      case 'appSecretRef': return status.credentials?.appSecretRef
      case 'appId': return status.credentials?.appIdConfigured === true ? 'set' : ''
      case 'appSecret': return status.credentials?.appSecretConfigured === true ? 'set' : ''
      default: return undefined
    }
  }

  /** One config value, from the live status first and the form snapshot second. */
  function configValueOf(snapshot, status, key) {
    const fromStatus = statusValueOf(status, key)
    if (fromStatus !== undefined) return fromStatus
    return snapshot === undefined || snapshot.value === undefined ? undefined : snapshot.value[key]
  }

  /** Format an epoch-ms stamp for the connection card; absent → the none label. */
  function stampOf(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return undefined
    try {
      return new Date(ms).toLocaleString()
    } catch {
      return String(ms)
    }
  }

  loader.load({
    id: PACKAGE,
    factory(require) {
      const React = require('react')
      const h = React.createElement
      const { useState, useEffect, useRef, useCallback, useMemo } = React

      /** A native button — no Harness Client package is required. */
      const Btn = ({ children, onClick, disabled, variant, ...rest }) =>
        h('button', {
          className: `fsr-btn${variant === 'primary' ? ' fsr-btn-primary' : ''}`,
          onClick,
          disabled: disabled === true,
          type: 'button',
          ...rest,
        }, children)

      /** Visible write feedback: saving / saved / failed / conflict. */
      function Feedback({ t, phase, failure }) {
        if (phase === 'idle' || phase === '') return null
        if (phase === 'saving') return h('span', { className: 'fsr-hint', role: 'status' }, t('saving'))
        if (phase === 'saved') return h('span', { className: 'fsr-ok', role: 'status' }, t('saved'))
        if (phase === 'conflict') return h('span', { className: 'fsr-err', role: 'status' }, t('configStatusConflict'))
        return h('span', { className: 'fsr-err', role: 'status' },
          `${t('saveFailed')}${failure === '' ? '' : `: ${failure}`}`)
      }

      /** One `label + explanation + control + feedback` row. */
      function FieldRow({ t, configKey, badge, children }) {
        return h('div', { className: 'fsr-row' },
          h('span', { className: 'fsr-label' }, t(configKey),
            badge === true ? h('span', { className: 'fsr-badge' }, t('reconnectBadge')) : null),
          h('span', { className: 'fsr-hint' }, t(`explain_${configKey}`)),
          children)
      }

      /** An on/off switch: a real `role="switch"` button with visible 开/关 text. */
      function Switch({ t, checked, disabled, onToggle }) {
        const on = checked === true
        return h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': on,
          className: `fsr-switch${on ? ' fsr-switch-on' : ''}`,
          disabled: disabled === true,
          onClick: () => { if (disabled !== true) onToggle(!on) },
        }, on ? t('on') : t('off'))
      }

      /**
       * One volatile (hot-applied) key. Writes go through the host settings
       * form; a revision conflict re-reads the snapshot and retries ONCE with
       * the fresh revision before it surfaces.
       */
      function VolatileRow({ t, source, snapshot, configKey, kind, options, min, max, step }) {
        const [phase, setPhase] = useState('idle')
        const [failure, setFailure] = useState('')
        const value = snapshot === undefined || snapshot.value === undefined ? undefined : snapshot.value[configKey]
        const [draft, setDraft] = useState(() => (value === undefined ? '' : String(value)))
        useEffect(() => { setDraft(value === undefined ? '' : String(value)) }, [value])
        const write = useCallback(async (next) => {
          setPhase('saving')
          setFailure('')
          try {
            const ops = [{ op: 'set', path: [configKey], value: next }]
            let ok = await source.mutate(ops, snapshot === undefined ? undefined : snapshot.revision)
            if (ok === false) {
              const fresh = readSnapshot(source)
              ok = await source.mutate(ops, fresh === undefined ? undefined : fresh.revision)
              if (ok === false) {
                setPhase('conflict')
                return
              }
            }
            setPhase('saved')
          } catch (error) {
            setPhase('failed')
            setFailure(messageOf(error))
          }
        }, [source, configKey, snapshot])
        let control
        if (kind === 'switch') {
          const on = value === true || value === 'on'
          control = h(Switch, {
            t,
            checked: on,
            disabled: phase === 'saving',
            onToggle: (next) => void write(typeof value === 'string' ? (next ? 'on' : 'off') : next),
          })
        } else if (kind === 'select') {
          control = h('select', {
            className: 'fsr-select',
            value: String(value ?? options[0]),
            onChange: (event) => void write(event.currentTarget.value),
          }, options.map((choice) => h('option', { key: choice, value: choice }, t(`opt_${choice}`))))
        } else {
          control = h('input', {
            className: 'fsr-input',
            type: 'number',
            min,
            max,
            step: step ?? 1,
            value: draft,
            onChange: (event) => {
              const raw = event.currentTarget.value
              setDraft(raw)
              const parsed = Number(raw)
              if (raw.trim() === '' || !Number.isSafeInteger(parsed)) {
                setPhase('failed')
                setFailure(t('invalidNumber'))
                return
              }
              if (typeof min === 'number' && parsed < min || typeof max === 'number' && parsed > max) {
                setPhase('failed')
                setFailure(formatOf(t('invalidRange'), { min, max }))
                return
              }
              void write(parsed)
            },
          })
        }
        return h(FieldRow, { t, configKey },
          h('div', { className: 'fsr-field' }, control, h(Feedback, { t, phase, failure })))
      }

      /**
       * One identity key, written through `feishu/config/write` (the host
       * reconnects the bot). Every write shows saving / saved / failed.
       */
      function IdentityRow({ t, rpc, snapshot, status, onWritten, configKey, kind, options }) {
        const [phase, setPhase] = useState('idle')
        const [failure, setFailure] = useState('')
        const value = configValueOf(snapshot, status, configKey)
        const [draft, setDraft] = useState(() => {
          if (Array.isArray(value)) return value.join('\n')
          return value === undefined ? '' : String(value)
        })
        useEffect(() => {
          setDraft(Array.isArray(value) ? value.join('\n') : value === undefined ? '' : String(value))
        }, [value])
        const write = useCallback(async (next) => {
          setPhase('saving')
          setFailure('')
          try {
            await rpc('config/write', { key: configKey, value: next })
            setPhase('saved')
            if (typeof onWritten === 'function') onWritten()
          } catch (error) {
            setPhase('failed')
            setFailure(messageOf(error))
          }
        }, [rpc, configKey])
        let control
        if (kind === 'switch') {
          control = h(Switch, {
            t,
            checked: value !== 'off',
            disabled: phase === 'saving',
            onToggle: (next) => void write(next ? 'on' : 'off'),
          })
        } else if (kind === 'select') {
          control = h('select', {
            className: 'fsr-select',
            value: String(value ?? options[0]),
            onChange: (event) => void write(event.currentTarget.value),
          }, options.map((choice) => h('option', { key: choice, value: choice }, t(`opt_${choice}`))))
        } else if (kind === 'textarea') {
          control = h('div', { className: 'fsr-field' },
            h('textarea', {
              className: 'fsr-textarea',
              value: draft,
              onChange: (event) => setDraft(event.currentTarget.value),
            }),
            h(Btn, {
              variant: 'primary',
              disabled: phase === 'saving',
              onClick: () => void write(draft.split('\n').map((line) => line.trim()).filter((line) => line !== '')),
            }, t('operatorsSave')))
        } else {
          control = h('div', { className: 'fsr-field' },
            h('input', {
              className: 'fsr-input',
              type: 'text',
              value: draft,
              onChange: (event) => setDraft(event.currentTarget.value),
            }),
            h(Btn, {
              variant: 'primary',
              disabled: phase === 'saving',
              onClick: () => {
                const next = draft.trim()
                if (!REF_NAME_PATTERN.test(next)) {
                  setPhase('failed')
                  setFailure(t('refInvalid'))
                  return
                }
                void write(next)
              },
            }, t('save')))
        }
        const hint = kind === 'textarea' ? t('operatorsHint') : kind === 'text' ? t('refHint') : null
        return h(FieldRow, { t, configKey, badge: true },
          hint === null ? null : h('span', { className: 'fsr-hint' }, hint),
          h('div', { className: 'fsr-field' }, control, h(Feedback, { t, phase, failure })))
      }

      /** The grouped configuration section. */
      function ConfigSection({ t, source, snapshot, status, rpc, onWritten }) {
        const volatileRows = [
          { key: 'navbarEntry', kind: 'select', options: ['auto', 'show', 'hide'] },
          { key: 'statusIntervalMs', kind: 'number', min: 5000, max: 600000 },
          { key: 'bodySegmentChars', kind: 'number', min: 500, max: 30000 },
          { key: 'resumeListStyle', kind: 'select', options: ['auto', 'table', 'list'] },
          { key: 'btwContextMessages', kind: 'number', min: 0, max: 50 },
          { key: 'backgroundPush', kind: 'select', options: ['off', 'cron', 'all'] },
          { key: 'roundButtons', kind: 'switch' },
          { key: 'toolDetail', kind: 'select', options: ['off', 'brief', 'full'] },
          { key: 'askRace', kind: 'switch' },
          { key: 'askRouterTakeover', kind: 'switch' },
          { key: 'foreignAskAnswer', kind: 'switch' },
          { key: 'askTimeoutMs', kind: 'number', min: 0, max: 3600000 },
        ]
        const identityRows = [
          { key: 'mode', kind: 'switch' },
          { key: 'domain', kind: 'select', options: ['feishu', 'lark'] },
          { key: 'stateScope', kind: 'select', options: ['shared', 'isolated'] },
          { key: 'operators', kind: 'textarea' },
          { key: 'appIdRef', kind: 'text' },
          { key: 'appSecretRef', kind: 'text' },
        ]
        const plainConfigured = (key) => {
          const raw = configValueOf(snapshot, status, key)
          if (typeof raw === 'string') return raw !== ''
          return undefined
        }
        return h('section', { className: 'fsr-card' },
          h('h4', { className: 'fsr-title' }, t('sectionConfig')),
          h('p', { className: 'fsr-group-title' }, t('groupVolatile')),
          source === undefined
            ? h('p', { className: 'fsr-status' }, t('configUnavailable'))
            : volatileRows.map((row) => h(VolatileRow, {
              key: row.key,
              t,
              source,
              snapshot,
              configKey: row.key,
              kind: row.kind,
              options: row.options,
              min: row.min,
              max: row.max,
            })),
          h('p', { className: 'fsr-group-title' }, t('groupIdentity')),
          rpc === undefined
            ? h('p', { className: 'fsr-status' }, t('identityUnavailable'))
            : identityRows.map((row) => h(IdentityRow, {
              key: row.key,
              t,
              rpc,
              snapshot,
              status,
              onWritten,
              configKey: row.key,
              kind: row.kind,
              options: row.options,
            })),
          h('p', { className: 'fsr-group-title' }, t('groupReadOnly')),
          h('p', { className: 'fsr-warn' }, t('readonlyWarning')),
          PLAINTEXT_KEYS.map((key) => h(FieldRow, { key, t, configKey: key },
            h('input', {
              className: 'fsr-input',
              type: 'text',
              readOnly: true,
              disabled: true,
              'aria-readonly': true,
              value: plainConfigured(key) === true ? t('readonlyValue') : t('readonlyUnset'),
            }))))
      }

      /** One status fetch on mount + manual refresh, never a poll. */
      function useStatus(rpc) {
        const [status, setStatus] = useState(null)
        const [phase, setPhase] = useState(rpc === undefined ? 'failed' : 'loading')
        const [failure, setFailure] = useState(rpc === undefined ? '' : '')
        const seqRef = useRef(0)
        const load = useCallback(async () => {
          if (rpc === undefined) {
            setPhase('failed')
            return
          }
          const seq = ++seqRef.current
          setPhase((prev) => (prev === 'ready' ? 'ready' : 'loading'))
          try {
            const next = await rpc('status')
            if (seqRef.current !== seq) return
            setStatus(next === null || typeof next !== 'object' ? {} : next)
            setFailure('')
            setPhase('ready')
          } catch (error) {
            if (seqRef.current !== seq) return
            setFailure(messageOf(error))
            setPhase('failed')
          }
        }, [rpc])
        useEffect(() => { void load() }, [load])
        return { status, phase, failure, load }
      }

      /**
       * Page header: title plus a right-aligned version area. ONE automatic
       * `upgrade/check` on mount (no polling); a failed check renders an inline
       * error with a retry and never blanks the page.
       */
      function PageHeader({ t, rpc, version }) {
        const [state, setState] = useState({ phase: 'idle', current: undefined, latest: undefined, updateAvailable: false, failure: '', failureKind: 'check', confirming: false, done: '' })
        const check = useCallback(async () => {
          if (rpc === undefined) return
          setState((prev) => ({ ...prev, phase: 'checking', failure: '', failureKind: 'check' }))
          try {
            const result = await rpc('upgrade', { action: 'check' })
            const next = result === null || typeof result !== 'object' ? {} : result
            setState((prev) => ({
              ...prev,
              phase: 'checked',
              current: next.current === undefined ? prev.current : next.current,
              latest: next.latest,
              updateAvailable: next.updateAvailable === true,
              failure: '',
            }))
          } catch (error) {
            setState((prev) => ({ ...prev, phase: 'failed', failureKind: 'check', failure: messageOf(error) }))
          }
        }, [rpc])
        useEffect(() => { void check() }, [check])
        const run = useCallback(async () => {
          if (rpc === undefined) return
          const target = state.latest
          if (typeof target !== 'string' || target === '') return
          setState((prev) => ({ ...prev, phase: 'upgrading', failure: '', failureKind: 'upgrade', confirming: false }))
          try {
            const result = await rpc('upgrade', { action: 'run', target })
            const done = result !== null && typeof result === 'object' && typeof result.version === 'string'
              ? formatOf(t('upgraded'), { version: result.version })
              : formatOf(t('upgraded'), { version: target })
            setState((prev) => ({ ...prev, phase: 'upgraded', done, updateAvailable: false, confirming: false }))
          } catch (error) {
            setState((prev) => ({ ...prev, phase: 'failed', failureKind: 'upgrade', failure: messageOf(error) }))
          }
        }, [rpc, state.latest, t])
        const current = state.current === undefined ? version : state.current
        const versionLine = h('div', { className: 'fsr-version-line' },
          h('span', { className: 'fsr-hint' }, `${t('currentVersion')}: ${current === undefined || current === null ? t('connNone') : String(current)}`),
          h('span', { className: 'fsr-hint' }, `${t('latestVersion')}: ${state.latest === undefined || state.latest === null ? t('connNone') : String(state.latest)}`),
          state.updateAvailable === true && typeof state.latest === 'string'
            ? h('button', {
              type: 'button',
              className: 'fsr-chip',
              onClick: () => void check(),
            }, `v${String(current ?? '')} → v${state.latest}`)
            : null,
          state.updateAvailable === true && typeof state.latest === 'string'
            ? (state.confirming
                ? [
                    h(Btn, { key: 'yes', variant: 'primary', disabled: state.phase === 'upgrading', onClick: () => void run() }, t('upgradeConfirm')),
                    h(Btn, { key: 'no', disabled: state.phase === 'upgrading', onClick: () => setState((prev) => ({ ...prev, confirming: false })) }, t('upgradeCancel')),
                  ]
                : h(Btn, { key: 'upgrade', variant: 'primary', onClick: () => setState((prev) => ({ ...prev, confirming: true })) }, t('upgrade')))
            : null,
          h(Btn, { disabled: state.phase === 'checking' || state.phase === 'upgrading', onClick: () => void check() },
            state.phase === 'checking' ? t('checking') : t('checkUpdate')))
        return h('div', { className: 'fsr-header' },
          h('h3', { className: 'fsr-h1' }, t('pageTitle')),
          h('div', { className: 'fsr-version' },
            versionLine,
            state.phase === 'checked' && state.updateAvailable !== true
              ? h('span', { className: 'fsr-ok', role: 'status' }, t('upToDate'))
              : null,
            state.phase === 'upgrading' ? h('span', { className: 'fsr-hint', role: 'status' }, t('upgrading')) : null,
            state.phase === 'upgraded' ? h('span', { className: 'fsr-ok', role: 'status' }, state.done) : null,
            state.phase === 'failed'
              ? h('span', { className: 'fsr-err', role: 'status' },
                  `${state.failureKind === 'upgrade' ? t('upgradeFailed') : t('checkFailed')}${state.failure}`,
                  h(Btn, { onClick: () => void (state.failureKind === 'upgrade' ? run() : check()) }, t('retry')))
              : null))
      }

      /** The connection card; a payload without `connection` degrades to one line. */
      function ConnectionCard({ t, status }) {
        const connection = status === null || typeof status !== 'object' ? undefined : status.connection
        if (connection === undefined || connection === null || typeof connection !== 'object') {
          return h('section', { className: 'fsr-card' },
            h('h4', { className: 'fsr-title' }, t('sectionConnection')),
            h('p', { className: 'fsr-status' }, `${t('connState')}: ${t('conn_unknown')}`))
        }
        const state = typeof connection.state === 'string' ? connection.state : 'unknown'
        const stateLabel = t(`conn_${state}`) === `conn_${state}` ? t('conn_unknown') : t(`conn_${state}`)
        const next = stampOf(connection.nextConnectTime)
        const last = stampOf(connection.lastConnectTime)
        const since = stampOf(connection.since)
        return h('section', { className: 'fsr-card' },
          h('h4', { className: 'fsr-title' }, t('sectionConnection')),
          h('div', { className: 'fsr-grid' },
            h('span', { className: 'fsr-dt' }, t('connState')),
            h('span', { className: `fsr-dd ${state === 'connected' ? 'fsr-ok' : state === 'failed' ? 'fsr-err' : ''}` }, stateLabel),
            h('span', { className: 'fsr-dt' }, t('connAttempts')),
            h('span', { className: 'fsr-dd' }, String(connection.reconnectAttempts ?? 0)),
            h('span', { className: 'fsr-dt' }, t('connLastError')),
            h('span', { className: 'fsr-dd fsr-err' },
              typeof connection.lastError === 'string' && connection.lastError !== '' ? connection.lastError : t('connNone')),
            h('span', { className: 'fsr-dt' }, t('connNextConnect')),
            h('span', { className: 'fsr-dd' }, next === undefined ? t('connNone') : next),
            h('span', { className: 'fsr-dt' }, t('connLastConnect')),
            h('span', { className: 'fsr-dd' }, last === undefined ? t('connNone') : last),
            h('span', { className: 'fsr-dt' }, t('connSince')),
            h('span', { className: 'fsr-dd' }, since === undefined ? t('connNone') : since),
            h('span', { className: 'fsr-dt' }, t('boundSession')),
            h('span', { className: 'fsr-dd fsr-code' },
              status.boundSessionId === undefined || status.boundSessionId === null ? t('boundNone') : String(status.boundSessionId)),
            h('span', { className: 'fsr-dt' }, t('lastChat')),
            h('span', { className: 'fsr-dd fsr-code' },
              status.lastChatId === undefined || status.lastChatId === null ? t('boundNone') : String(status.lastChatId))))
      }

      /** The read-only runtime card (armed / domain / pairing / operators / refs). */
      function RuntimeCard({ t, status, phase, failure, load }) {
        if (phase === 'loading' && status === null) {
          return h('section', { className: 'fsr-card' },
            h('h4', { className: 'fsr-title' }, t('sectionRuntime')),
            h('p', { className: 'fsr-status' }, t('refreshing')))
        }
        if (phase === 'failed' && status === null) {
          return h('section', { className: 'fsr-card' },
            h('h4', { className: 'fsr-title' }, t('sectionRuntime')),
            h('p', { className: 'fsr-err' }, `${t('loadFailed')}${failure}`),
            h('div', null, h(Btn, { onClick: () => void load() }, t('retry'))))
        }
        const ops = status === null || typeof status !== 'object' ? null : status.operators
        const creds = status === null || typeof status !== 'object' ? null : status.credentials
        return h('section', { className: 'fsr-card' },
          h('h4', { className: 'fsr-title' }, t('sectionRuntime'),
            h(Btn, { onClick: () => void load(), style: { marginLeft: '8px' } }, t('refresh'))),
          phase === 'failed' ? h('p', { className: 'fsr-err' }, `${t('loadFailed')}${failure}`) : null,
          status === null ? null : h('div', { className: 'fsr-grid' },
            h('span', { className: 'fsr-dt' }, 'armed'),
            h('span', { className: 'fsr-dd' }, status.armed === true
              ? h('span', { className: 'fsr-ok' }, t('armedYes'))
              : h('span', { className: 'fsr-no' }, t('armedNo'))),
            h('span', { className: 'fsr-dt' }, t('domain')),
            h('span', { className: 'fsr-dd' }, String(status.domain)),
            h('span', { className: 'fsr-dt' }, t('pairingMode')),
            h('span', { className: 'fsr-dd' }, status.pairingMode === true ? t('pairingModeOn') : t('pairingModeOff')),
            h('span', { className: 'fsr-dt' }, 'configured'),
            h('span', { className: 'fsr-dd' }, status.configured === true
              ? h('span', { className: 'fsr-ok' }, t('configuredYes'))
              : h('span', { className: 'fsr-no' }, t('configuredNo'))),
            h('span', { className: 'fsr-dt' }, t('stateScopeRow')),
            h('span', { className: 'fsr-dd' }, String(status.stateScope)),
            h('span', { className: 'fsr-dt' }, 'statePath'),
            h('span', { className: 'fsr-dd fsr-code' }, String(status.statePath)),
            ops === null || ops === undefined ? null : [
              h('span', { className: 'fsr-dt', key: 'ops-dt' }, t('operators')),
              h('span', { className: 'fsr-dd', key: 'ops-dd' },
                h('div', null, `${t('operatorsConfig')}: ${ops.config.length}`),
                h('div', null, `${t('operatorsPaired')}: ${ops.paired.length}`),
                h('div', null, `${t('operatorsEnv')}: ${ops.env.length}`),
                h('div', null, `${t('operatorsEffective')}: ${ops.effective.length}`),
                ops.effective.length === 0
                  ? h('div', { className: 'fsr-hint' }, t('operatorsEmpty'))
                  : h('ul', { className: 'fsr-list' }, ops.effective.map((id) => h('li', { key: id, className: 'fsr-code' }, id)))),
            ],
            creds === null || creds === undefined ? null : [
              h('span', { className: 'fsr-dt', key: 'cred-dt' }, t('credentials')),
              h('span', { className: 'fsr-dd', key: 'cred-dd' },
                h('div', null,
                  `${t('appIdLabel')} (${creds.appIdRef}): `,
                  creds.appIdConfigured === true
                    ? h('span', { className: 'fsr-ok' }, t('credentialSet'))
                    : h('span', { className: 'fsr-no' }, t('credentialUnset'))),
                h('div', null,
                  `${t('appSecretLabel')} (${creds.appSecretRef}): `,
                  creds.appSecretConfigured === true
                    ? h('span', { className: 'fsr-ok' }, t('credentialSet'))
                    : h('span', { className: 'fsr-no' }, t('credentialUnset'))),
                h('div', { className: 'fsr-hint' }, `${t('credentialSource')}: ${String(creds.source)}`)),
            ]))
      }

      /** A native secret field (no Harness Client package). */
      function SecretField({ id, label, hint, disabled, text, onEdit, stateLabel }) {
        return h('div', { className: 'fsr-row' },
          h('label', { className: 'fsr-label', htmlFor: id }, label,
            stateLabel === undefined || stateLabel === '' ? null : h('span', { className: 'fsr-hint' }, ` — ${stateLabel}`)),
          hint === undefined ? null : h('span', { className: 'fsr-hint' }, hint),
          h('input', {
            id,
            className: 'fsr-input',
            type: 'password',
            value: text,
            disabled: disabled === true,
            autoComplete: 'off',
            onChange: (event) => onEdit(event.currentTarget.value),
          }))
      }

      /** One credential field + save/clear with confirmation. */
      function CredentialField({ t, refName, label, actions }) {
        const [state, setState] = useState({ loaded: false, configured: false, writable: true })
        const [draft, setDraft] = useState('')
        const [phase, setPhase] = useState('idle')
        const [failure, setFailure] = useState('')
        const [confirming, setConfirming] = useState(false)
        const load = useCallback(async () => {
          try {
            const next = await actions.describe(refName)
            setState({ loaded: true, configured: next.configured, writable: next.writable })
          } catch (error) {
            setState({ loaded: false, configured: false, writable: false })
            setFailure(messageOf(error))
          }
        }, [actions, refName])
        useEffect(() => { void load() }, [load])
        const busy = phase === 'saving' || phase === 'clearing'
        const save = async () => {
          if (draft.trim() === '') return
          setPhase('saving')
          setFailure('')
          try {
            await actions.setKey(refName, draft.trim())
            setDraft('')
            setPhase('saved')
          } catch (error) {
            setPhase('failed')
            setFailure(messageOf(error))
          }
          await load()
        }
        const clear = async () => {
          setPhase('clearing')
          setFailure('')
          try {
            await actions.clearKey(refName)
            setPhase('cleared')
            setConfirming(false)
          } catch (error) {
            setPhase('failed')
            setFailure(messageOf(error))
          }
          await load()
        }
        const stateLabel = state.loaded ? (state.configured ? t('keySet') : t('keyUnset')) : ''
        const controls = [h(SecretField, {
          key: 'field',
          id: `feishu-cred-${refName}`,
          label,
          hint: formatOf(t('credentialHint'), { ref: refName }),
          disabled: busy || state.loaded && !state.writable,
          text: draft,
          stateLabel,
          onEdit: (text) => { setDraft(text); if (!busy) { setPhase('idle'); setFailure('') } },
        })]
        controls.push(h('div', { key: 'controls', className: 'fsr-field' },
          h(Btn, { variant: 'primary', disabled: busy || draft.trim() === '', onClick: () => void save() },
            phase === 'saving' ? t('savingKey') : t('save')),
          state.configured && state.writable ? (confirming
            ? [
                h(Btn, { key: 'confirm', disabled: busy, onClick: () => void clear() }, t('clearConfirm')),
                h(Btn, { key: 'cancel', disabled: busy, onClick: () => setConfirming(false) }, t('clearCancel')),
              ]
            : h(Btn, { key: 'ask', disabled: busy, onClick: () => setConfirming(true) }, t('clear')))
          : null,
          phase === 'saved' ? h('span', { className: 'fsr-ok', key: 'saved' }, t('saved')) : null,
          phase === 'cleared' ? h('span', { className: 'fsr-ok', key: 'cleared' }, t('cleared')) : null,
          phase === 'failed' ? h('span', { className: 'fsr-err', key: 'failed' }, `${t('saveFailed')}: ${failure}`) : null))
        return h('div', { className: 'fsr-row' }, ...controls)
      }

      /** The unbind / reconnect actions row, each with a confirmation click. */
      function ActionRow({ t, rpc, onDone }) {
        const [confirming, setConfirming] = useState(null)
        const [busy, setBusy] = useState(false)
        const [notice, setNotice] = useState(null)
        const run = async (endpoint, doneText) => {
          setBusy(true)
          setNotice(null)
          try {
            await rpc(endpoint)
            setNotice({ ok: true, text: doneText })
            setConfirming(null)
            if (onDone !== undefined) onDone()
          } catch (error) {
            setNotice({ ok: false, text: `${t('actionFailed')}${messageOf(error)}` })
          } finally {
            setBusy(false)
          }
        }
        const one = (key, label, confirmLabel, doneText) => confirming === key
          ? [
              h(Btn, { key: `${key}-yes`, variant: 'primary', disabled: busy, onClick: () => void run(key, doneText) }, confirmLabel),
              h(Btn, { key: `${key}-no`, disabled: busy, onClick: () => setConfirming(null) }, t('clearCancel')),
            ]
          : h(Btn, { key, disabled: busy, onClick: () => setConfirming(key) }, label)
        return h('div', { className: 'fsr-actions' },
          one('unbind', t('unbind'), t('unbindConfirm'), t('unbindDone')),
          one('reconnect', t('reconnect'), t('reconnectConfirm'), t('reconnectDone')),
          confirming !== null ? h('span', { className: 'fsr-hint' }, t('confirmHint')) : null,
          notice === null
            ? null
            : h('span', { className: notice.ok ? 'fsr-ok' : 'fsr-err', role: 'status' }, notice.text))
      }

      /** Normalize `props.formSource` (new) or `props.form` (row page) into one seam. */
      function resolveSource(props) {
        if (props.formSource !== undefined && props.formSource !== null &&
            typeof props.formSource.mutate === 'function') {
          return props.formSource
        }
        const form = props.form
        if (form === undefined || form === null || typeof form.mutate !== 'function') return undefined
        return {
          getSnapshot: () => form.state,
          subscribe: () => () => {},
          mutate: (ops, revision) => form.mutate(ops, revision),
        }
      }

      /**
       * The page. `view === 'summary'` returns ONE STRING (the plugin list
       * subtitle); `view === 'page'` renders the whole surface. A throw out
       * of the element tree would blank the slot, so element construction is
       * fenced and degrades to one notice line.
       */
      function RowPage(props) {
        const tBound = typeof props.t === 'function' ? props.t : (key) => key
        if (props.view === 'summary') {
          return tBound('summary')
        }
        // Hooks live in PageBody, never in RowPage: the summary view must not
        // change the hook count of the page view.
        return h(PageBody, { ...props, t: tBound })
      }

      /** The page body — every hook of the page lives here. */
      function PageBody(props) {
        // A throwing host translator must never blank the page — fall back to
        // the raw key.
        const tBound = (key, args) => {
          try {
            return props.t(key, args)
          } catch {
            return key
          }
        }
        // The slot's `inject()` result is spread ONTO props by the host (the
        // anysearch/orchestrator precedent: `props.describe`, `props.setKey`),
        // not delivered as a nested `actions` object.
        const rpc = typeof props.rpc === 'function' ? props.rpc : undefined
        // The standalone `main` panel opts into the bounded scroll container;
        // the Plugins row page (same component) does not — that host scrolls.
        const pageClass = props.standalone === true
          ? 'fsr-page fsr-page-standalone'
          : 'fsr-page'
        const actions = typeof props.describe === 'function'
          ? { describe: props.describe, setKey: props.setKey, clearKey: props.clearKey }
          : undefined
        // One stable source identity for this component instance — a fresh
        // object each render would re-run the subscription effect forever.
        const source = useMemo(() => resolveSource(props), [props.form, props.formSource])
        const [snapshot, setSnapshot] = useState(() => readSnapshot(source))
        useEffect(() => { setSnapshot(readSnapshot(source)) }, [source])
        useEffect(() => {
          if (source === undefined || typeof source.subscribe !== 'function') return undefined
          let unsubscribe
          try {
            unsubscribe = source.subscribe(() => setSnapshot(readSnapshot(source)))
          } catch {
            unsubscribe = undefined
          }
          return () => { if (typeof unsubscribe === 'function') unsubscribe() }
        }, [source])
        const { status, phase, failure, load } = useStatus(rpc)
        try {
          const value = snapshot === undefined || snapshot.value === undefined ? {} : snapshot.value
        const refOf = (key, fallback) => String(configValueOf(snapshot, status, key) ?? value[key] ?? fallback)
          return h('div', { className: pageClass },
            h(PageHeader, { t: tBound, rpc, version: status === null ? undefined : status.version }),
            rpc === undefined
              ? h('p', { className: 'fsr-status' }, tBound('rpcUnavailable'))
              : null,
            h(ConnectionCard, { t: tBound, status }),
            h(RuntimeCard, { t: tBound, status, phase, failure, load }),
            h(ConfigSection, { t: tBound, source, snapshot, status, rpc, onWritten: () => void load() }),
            actions !== undefined && actions.describe !== undefined
              ? h('section', { className: 'fsr-card' },
                  h('h4', { className: 'fsr-title' }, tBound('sectionCredentials')),
                  h(CredentialField, { t: tBound, refName: refOf('appIdRef', DEFAULT_APP_ID_REF), label: tBound('appIdLabel'), actions }),
                  h(CredentialField, { t: tBound, refName: refOf('appSecretRef', DEFAULT_APP_SECRET_REF), label: tBound('appSecretLabel'), actions }))
              : null,
            rpc !== undefined
              ? h('section', { className: 'fsr-card' },
                  h('h4', { className: 'fsr-title' }, tBound('sectionActions')),
                  h(ActionRow, { t: tBound, rpc, onDone: () => void load() }))
              : null)
        } catch (error) {
          return h('p', { className: 'fsr-err' }, `${tBound('sectionUnavailable')}${messageOf(error)}`)
        }
      }

      /**
       * Sidebar glyph for the standalone page entry: an inline chat bubble at
       * the requested edge (no Harness Client package required).
       */
      function PanelIcon({ size }) {
        const edge = typeof size === 'number' && Number.isFinite(size) ? size : 20
        return h('svg', {
          width: edge,
          height: edge,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
          h('path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }),
          h('path', { d: 'M8 10h.01M12 10h.01M16 10h.01' }))
      }

      /** Required browser services. `configForms` is bound lazily — older
       *  hosts (and the Plugins row surface) need this bundle to mount even
       *  when the settings service is absent. */
      const inject = ['slots', 'locale', 'remote', 'remote.credentials', 'connection']

      /** Register the page, its dictionaries, its stylesheet and the sidebar entry. */
      function apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), `${PACKAGE}: dictionaries`)
        ctx.effect(() => {
          const doc = globalThis.document
          if (doc === undefined) return
          const style = doc.createElement('style')
          style.dataset.plugin = PACKAGE
          style.textContent = CSS
          doc.head.append(style)
          return () => { style.remove() }
        }, `${PACKAGE}: panel style`)
        const rpc = async (endpoint, payload) => {
          const connection = ctx.connection
          if (connection === undefined || typeof connection.rpc?.call !== 'function') {
            throw new Error('ctx.connection.rpc is unavailable in this deployment')
          }
          const result = await connection.rpc.call('/api', `${RPC_NAMESPACE}/${endpoint}`, payload ?? {})
          if (result === undefined || result === null || result.ok === undefined || result.ok === false) {
            throw new Error(messageOf(result === undefined || result === null ? undefined : result.error) || `${endpoint} was refused`)
          }
          return result.value
        }
        const actions = {
          t,
          rpc,
          describe: (ref) => readCredential(ctx, ref),
          setKey: async (ref, value) => {
            unwrap(await credentialsSeam(ctx).set(ref, value), 'credentials.set')
          },
          clearKey: async (ref) => {
            unwrap(await credentialsSeam(ctx).unset(ref), 'credentials.unset')
          },
        }
        // `slots.inject` rather than a bare `register`: the Plugins page
        // declares `plugins.row.config` when it mounts, which can follow
        // this activation.
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: ROW_KEY,
          locale: NS,
          inject: () => actions,
        }, RowPage))

        // Standalone settings page: the host projects this plugin's ConfigForm
        // through `configForms`. The service may activate AFTER apply(), so
        // resolve it dynamically and rebind on injection; a pre-0.20 host
        // without it keeps the page mounted with its notice line.
        const formListeners = new Set()
        let formSource
        const setFormSource = (next) => {
          formSource = next
          for (const listener of formListeners) {
            try { listener() } catch { /* one bad listener must not break the rest */ }
          }
        }
        const readForms = (forms) => {
          try { return typeof forms?.get === 'function' ? forms.get('dsh-feishu') : undefined }
          catch { return undefined }
        }
        setFormSource(readForms(typeof ctx.get === 'function' ? ctx.get('configForms') : ctx.configForms))
        ctx.inject?.(['configForms'], (formsCtx) => {
          setFormSource(readForms(formsCtx.configForms))
          return () => setFormSource(undefined)
        })
        const formSourceFace = {
          getSnapshot: () => readSnapshot(formSource),
          subscribe: (listener) => {
            formListeners.add(listener)
            const off = typeof formSource?.subscribe === 'function'
              ? formSource.subscribe(listener)
              : undefined
            return () => {
              formListeners.delete(listener)
              if (typeof off === 'function') off()
            }
          },
          mutate: (ops, revision) => {
            if (formSource === undefined || typeof formSource.mutate !== 'function') return Promise.resolve(false)
            return formSource.mutate(ops, revision)
          },
        }
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          inject: () => ({ ...actions, formSource: formSourceFace, standalone: true }),
        }, RowPage))

        // Sidebar entry — ALWAYS registered unless the live `navbarEntry`
        // value is exactly `hide` (`show` and `auto` both register; nothing
        // about the bot's runtime state can hide it, so a failed or missing
        // read fails OPEN). The decision re-evaluates whenever the ConfigForm
        // snapshot changes; the whole subscription lives in a disposer this
        // effect owns.
        ctx.effect(() => {
          let dispose = null
          const registerSidebar = () => {
            let inner
            let outer
            outer = ctx.slots.inject('sidebar.panellist', () => {
              inner = ctx.slots.register({
                name: 'sidebar.panellist',
                id: PANEL_ID,
                order: 20,
                label: () => t('panel'),
                locale: NS,
              }, PanelIcon)
              return inner
            })
            // Both seams can hand back a disposer depending on the host
            // version; dispose whichever ones exist so a `hide` really
            // removes the entry.
            return () => {
              for (const dispose of [outer, inner]) {
                if (typeof dispose === 'function') {
                  try { dispose() } catch { /* contained */ }
                }
              }
            }
          }
          const evaluate = () => {
            let navbarEntry = 'auto'
            try {
              navbarEntry = readSnapshot(formSourceFace)?.value?.navbarEntry ?? 'auto'
            } catch {
              navbarEntry = 'auto'
            }
            const want = navbarEntry !== 'hide'
            if (want && dispose === null) {
              dispose = registerSidebar()
            } else if (!want && dispose !== null) {
              dispose()
              dispose = null
            }
          }
          evaluate()
          let unsubscribe
          try {
            unsubscribe = formSourceFace.subscribe(() => evaluate())
          } catch {
            unsubscribe = undefined
          }
          return () => {
            if (typeof unsubscribe === 'function') unsubscribe()
            if (dispose !== null) {
              dispose()
              dispose = null
            }
          }
        }, `${PACKAGE}: sidebar entry`)
      }

      return { inject, apply }
    },
  })
})()
