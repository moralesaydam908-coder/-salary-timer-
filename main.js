const { app, BrowserWindow, ipcMain, screen, dialog, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');

let widgetWin = null;
let mainWin = null;

const DEFAULT_FIXED_ITEMS = [
  { id: 'fix_rent', name: '房租 / 房贷', category: '房租房贷', amount: 3500, enabled: true },
  { id: 'fix_loan', name: '贷款还款（房贷/车贷/分期）', category: '贷款还款', amount: 0, enabled: true },
  { id: 'fix_util', name: '水电燃气宽带', category: '居家账单', amount: 500, enabled: true },
  { id: 'fix_sub', name: '长期自动续费会员（如 iCloud / 音乐）', category: '长期订阅', amount: 68, enabled: true }
];

const DEFAULT_STORE = {
  config: {
    salaryMin: 15000,
    salaryMax: 20000,
    workStart: '09:00',
    lunchStart: '12:00',
    lunchEnd: '13:30',
    workEnd: '18:30',
    workDays: 21.75,
    fixedItems: DEFAULT_FIXED_ITEMS,
    countMode: 'schedule',
    displayMode: 'net',
    themeStyle: 'minimal', // 'minimal' | 'festive' | 'scifi'
    privacy: false,
    demoMode: false,
    overtimePaid: false,
    overtimeRateType: 'multiplier', // 'multiplier' | 'hourly'
    overtimeMultiplier: 1.5,
    overtimeHourly: 100,
    overtimeMaxHours: 3,
    taxMode: 'gross_to_net', // 'direct'（直接填税后） | 'gross_to_net'（按税前自动算税后）
    taxCalcMethod: 'annual_avg', // 'annual_avg'（全年均摊） | 'monthly_cum'（当月累计预扣）
    customSocialBase: false,
    socialBase: 17500,
    pensionRate: 8,
    medicalRate: 2,
    medicalExtra: 3,
    unemploymentRate: 0.5,
    customHousingBase: false,
    housingBase: 17500,
    housingRate: 12,
    specialDeduction: 1500,
    showHousingPerk: true,
    overtimeAfterTax: true,
    workWeekdays: [1, 2, 3, 4, 5], // 0=周日, 1=周一 ... 6=周六（默认双休）
    autoTransferFixed: true, // 每日自动转入固定支出成本（仅从记录起始日起自动补录）
    trackingStartDate: '', // 开始记录日期，早于此日且无手动记录的日期不计营收与固定支出
    targetMonthlySave: 5000, // 目标每月存钱金额（用于花销分析安全日均浮动额度反推）
    savedBalance: 0, // 当前已有存款底仓（元），与已记录净盈利合并显示累计已存金额
    estimateUnrecorded: false // 是否将未记录日期按日常花销均价补算并合入总统计
  },
  session: {
    date: '',
    started: false,
    checkinTs: null,
    overtimeActive: false,
    overtimeStartTs: null,
    overtimeAccumSec: 0
  },
  dayStatus: {}, // { 'YYYY-MM-DD': 'work' | 'rest' | 'paid_leave' | 'unpaid_leave' }
  dailyFixedLedger: {}, // { 'YYYY-MM-DD': { amount, monthlyTotal, items, auto, settledAt } }
  lastAutoFixedDate: '',
  transactions: [],
  dailySnapshots: {}
};

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatLocalDate(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function parseLocalDate(str) {
  const [y, m, d] = String(str || '').split('-').map(Number);
  if (!y || !m || !d) return new Date();
  return new Date(y, m - 1, d);
}

function ensureAutoFixedLedger(store) {
  if (!store || !store.config) return false;
  store.dailyFixedLedger = store.dailyFixedLedger || {};
  const today = formatLocalDate();
  let changed = false;

  const txDates = (store.transactions || []).map(t => t.date).filter(Boolean).sort();
  const statusDates = Object.keys(store.dayStatus || {}).sort();
  const earliestExisting = [...txDates, ...statusDates].sort()[0] || '';

  if (!store.config.trackingStartDate || (earliestExisting && earliestExisting < store.config.trackingStartDate)) {
    store.config.trackingStartDate = earliestExisting || today;
    // 清理早于起始日且无任何手动流水/出勤记录的误补录历史日期
    const txSet = new Set(txDates);
    const statusSet = new Set(statusDates);
    Object.keys(store.dailyFixedLedger).forEach(d => {
      if (d < store.config.trackingStartDate && !txSet.has(d) && !statusSet.has(d)) {
        delete store.dailyFixedLedger[d];
      }
    });
    changed = true;
  }

  if (store.config.autoTransferFixed === false) return changed;

  const enabledFixed = (store.config.fixedItems || []).filter(i => i.enabled !== false && Number(i.amount) > 0);
  const fixedMonthly = enabledFixed.reduce((s, i) => s + (Number(i.amount) || 0), 0);
  const fixedDaily = Math.round((fixedMonthly / 30) * 100) / 100;
  if (fixedDaily <= 0) return changed;

  const now = new Date();
  const minLookbackDate = new Date(now);
  minLookbackDate.setDate(minLookbackDate.getDate() - 90);
  const minLookbackStr = formatLocalDate(minLookbackDate);

  // 仅从 trackingStartDate 起补录，绝不把之前没记录的日子算进去
  let startStr = store.config.trackingStartDate || today;
  if (startStr < minLookbackStr) startStr = minLookbackStr;
  if (startStr > today) startStr = today;

  const snapshot = {
    amount: fixedDaily,
    monthlyTotal: fixedMonthly,
    items: enabledFixed.map(i => ({
      name: i.name || '固定支出',
      category: i.category || '其他固定',
      monthly: Number(i.amount) || 0,
      daily: Math.round(((Number(i.amount) || 0) / 30) * 100) / 100
    })),
    auto: true,
    settledAt: now.toISOString()
  };

  // 收集所有已记录的日期（trackingStartDate~today + 已有固定账本/流水/出勤记录的日期），统一同步最新固定支出（含新增贷款）
  const targetDates = new Set();
  const cur = parseLocalDate(startStr);
  const end = parseLocalDate(today);
  let guard = 0;
  while (cur <= end && guard < 120) {
    targetDates.add(formatLocalDate(cur));
    cur.setDate(cur.getDate() + 1);
    guard++;
  }
  Object.keys(store.dailyFixedLedger || {}).forEach(d => { if (d <= today) targetDates.add(d); });
  (store.transactions || []).forEach(t => { if (t.date && t.date <= today) targetDates.add(t.date); });
  Object.keys(store.dayStatus || {}).forEach(d => { if (d <= today) targetDates.add(d); });

  targetDates.forEach(dStr => {
    const prev = store.dailyFixedLedger[dStr];
    if (!prev || prev.amount !== snapshot.amount || JSON.stringify(prev.items) !== JSON.stringify(snapshot.items)) {
      store.dailyFixedLedger[dStr] = { ...snapshot };
      changed = true;
    }
  });

  if (store.lastAutoFixedDate !== today) {
    store.lastAutoFixedDate = today;
    changed = true;
  }
  return changed;
}

function getDataPath() {
  return path.join(app.getPath('userData'), 'salary-timer-data.json');
}

function loadStore() {
  const filePath = getDataPath();
  let store = null;
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      const mergedConfig = { ...DEFAULT_STORE.config, ...(parsed.config || {}) };

      // 兼容旧版本：把旧的 fixedRent / fixedUtility / fixedSub 迁移到可自定义列表 fixedItems
      if (!Array.isArray(mergedConfig.fixedItems)) {
        mergedConfig.fixedItems = [
          { id: 'fix_rent', name: '房租 / 房贷', category: '房租房贷', amount: Number(mergedConfig.fixedRent) || 3500, enabled: true },
          { id: 'fix_loan', name: '贷款还款（房贷/车贷/分期）', category: '贷款还款', amount: 0, enabled: true },
          { id: 'fix_util', name: '水电燃气宽带', category: '居家账单', amount: Number(mergedConfig.fixedUtility) || 500, enabled: true },
          { id: 'fix_sub', name: '长期自动续费会员', category: '长期订阅', amount: Number(mergedConfig.fixedSub) || 68, enabled: true }
        ];
      } else if (!mergedConfig.fixedItems.some(i => i.category === '贷款还款' || i.id === 'fix_loan')) {
        mergedConfig.fixedItems.splice(1, 0, {
          id: 'fix_loan',
          name: '贷款还款（房贷/车贷/分期）',
          category: '贷款还款',
          amount: 0,
          enabled: true
        });
      }

      if (!Array.isArray(mergedConfig.workWeekdays)) {
        mergedConfig.workWeekdays = [1, 2, 3, 4, 5];
      }

      if (!['minimal', 'festive', 'scifi', 'pet'].includes(mergedConfig.themeStyle)) {
        mergedConfig.themeStyle = 'minimal';
      }

      store = {
        config: mergedConfig,
        session: { ...DEFAULT_STORE.session, ...(parsed.session || {}) },
        dayStatus: parsed.dayStatus || {},
        dailyFixedLedger: parsed.dailyFixedLedger || {},
        lastAutoFixedDate: parsed.lastAutoFixedDate || '',
        transactions: Array.isArray(parsed.transactions) ? parsed.transactions : [],
        dailySnapshots: parsed.dailySnapshots || {}
      };
    }
  } catch (err) {
    console.error('Failed to read store:', err);
  }
  if (!store) store = JSON.parse(JSON.stringify(DEFAULT_STORE));
  if (ensureAutoFixedLedger(store)) {
    saveStore(store);
  }
  return store;
}

function saveStore(store) {
  const filePath = getDataPath();
  const tmpPath = filePath + '.tmp';
  const prevPath = filePath.replace(/\.json$/, '.prev.json');
  try {
    if (fs.existsSync(filePath)) {
      try { fs.copyFileSync(filePath, prevPath); } catch (_) {}
    }
    fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf-8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    console.error('Failed to write store:', err);
  }
}

function broadcastStore(store) {
  if (widgetWin && !widgetWin.isDestroyed()) {
    widgetWin.webContents.send('store-updated', store);
  }
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.webContents.send('store-updated', store);
  }
}

function createWidgetWindow() {
  const { width } = screen.getPrimaryDisplay().workAreaSize;
  widgetWin = new BrowserWindow({
    width: 304,
    height: 112,
    x: width - 328,
    y: 44,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
    skipTaskbar: true,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  widgetWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  widgetWin.loadFile('widget.html');

  widgetWin.on('closed', () => {
    widgetWin = null;
  });
}

function createMainWindow(initialTab = 'today') {
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.show();
    mainWin.focus();
    mainWin.webContents.send('navigate-tab', initialTab);
    return;
  }

  mainWin = new BrowserWindow({
    width: 1040,
    height: 760,
    minWidth: 840,
    minHeight: 640,
    title: '薪酬计时器',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    backgroundColor: '#f8fafc',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWin.loadFile('index.html');
  mainWin.webContents.once('did-finish-load', () => {
    mainWin.webContents.send('navigate-tab', initialTab);
  });

  mainWin.on('close', (e) => {
    if (!app.isQuitting && widgetWin && !widgetWin.isDestroyed()) {
      e.preventDefault();
      mainWin.hide();
    }
  });

  mainWin.on('closed', () => {
    mainWin = null;
  });
}

const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWin && !mainWin.isDestroyed()) {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      mainWin.focus();
    } else {
      createMainWindow('today');
    }
  });

  app.whenReady().then(() => {
    createWidgetWindow();
    createMainWindow('today');

    globalShortcut.register('CommandOrControl+Shift+H', () => {
      if (!widgetWin || widgetWin.isDestroyed()) return;
      if (widgetWin.isVisible()) widgetWin.hide();
      else widgetWin.show();
    });

    app.on('activate', () => {
      if (!widgetWin) createWidgetWindow();
      createMainWindow('today');
    });
  });
}

app.on('before-quit', () => { app.isQuitting = true; });
app.on('will-quit', () => { globalShortcut.unregisterAll(); });

ipcMain.handle('store:load', () => loadStore());
ipcMain.handle('store:save', (_event, newStore) => {
  saveStore(newStore);
  broadcastStore(newStore);
  return { ok: true };
});
ipcMain.handle('app:open-main', (_event, tab) => {
  createMainWindow(tab || 'today');
  return { ok: true };
});
ipcMain.handle('app:toggle-widget', () => {
  if (!widgetWin || widgetWin.isDestroyed()) {
    createWidgetWindow();
    return { visible: true };
  }
  if (widgetWin.isVisible()) { widgetWin.hide(); return { visible: false }; }
  widgetWin.show();
  return { visible: true };
});
ipcMain.handle('app:quit', () => { app.isQuitting = true; app.quit(); });

ipcMain.handle('export:csv', async (_event, csvContent) => {
  const { canceled, filePath } = await dialog.showSaveDialog({
    title: '导出历史收支账单 (CSV)',
    defaultPath: `薪酬计时器账单_${new Date().toISOString().slice(0, 10)}.csv`,
    filters: [{ name: 'CSV 表格', extensions: ['csv'] }]
  });
  if (canceled || !filePath) return { canceled: true };
  fs.writeFileSync(filePath, '\uFEFF' + csvContent, 'utf-8');
  return { ok: true, filePath };
});

ipcMain.handle('export:json', async (_event, jsonContent) => {
  const { canceled, filePath } = await dialog.showSaveDialog({
    title: '导出完整数据备份 (JSON)',
    defaultPath: `薪酬计时器备份_${new Date().toISOString().slice(0, 10)}.json`,
    filters: [{ name: 'JSON 备份', extensions: ['json'] }]
  });
  if (canceled || !filePath) return { canceled: true };
  fs.writeFileSync(filePath, jsonContent, 'utf-8');
  return { ok: true, filePath };
});
