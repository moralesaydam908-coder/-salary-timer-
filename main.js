const { app, BrowserWindow, ipcMain, screen, dialog, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');

let widgetWin = null;
let mainWin = null;

const DEFAULT_FIXED_ITEMS = [
  { id: 'fix_rent', name: '房租 / 房贷', category: '房租房贷', amount: 3500, enabled: true },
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
    workWeekdays: [1, 2, 3, 4, 5] // 0=周日, 1=周一 ... 6=周六（默认双休）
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
  transactions: [],
  dailySnapshots: {}
};

function getDataPath() {
  return path.join(app.getPath('userData'), 'salary-timer-data.json');
}

function loadStore() {
  const filePath = getDataPath();
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      const mergedConfig = { ...DEFAULT_STORE.config, ...(parsed.config || {}) };

      // 兼容旧版本：把旧的 fixedRent / fixedUtility / fixedSub 迁移到可自定义列表 fixedItems
      if (!Array.isArray(mergedConfig.fixedItems)) {
        mergedConfig.fixedItems = [
          { id: 'fix_rent', name: '房租 / 房贷', category: '房租房贷', amount: Number(mergedConfig.fixedRent) || 3500, enabled: true },
          { id: 'fix_util', name: '水电燃气宽带', category: '居家账单', amount: Number(mergedConfig.fixedUtility) || 500, enabled: true },
          { id: 'fix_sub', name: '长期自动续费会员', category: '长期订阅', amount: Number(mergedConfig.fixedSub) || 68, enabled: true }
        ];
      }

      if (!Array.isArray(mergedConfig.workWeekdays)) {
        mergedConfig.workWeekdays = [1, 2, 3, 4, 5];
      }

      if (!['minimal', 'festive', 'scifi', 'pet'].includes(mergedConfig.themeStyle)) {
        mergedConfig.themeStyle = 'minimal';
      }

      return {
        config: mergedConfig,
        session: { ...DEFAULT_STORE.session, ...(parsed.session || {}) },
        dayStatus: parsed.dayStatus || {},
        transactions: Array.isArray(parsed.transactions) ? parsed.transactions : [],
        dailySnapshots: parsed.dailySnapshots || {}
      };
    }
  } catch (err) {
    console.error('Failed to read store:', err);
  }
  return JSON.parse(JSON.stringify(DEFAULT_STORE));
}

function saveStore(store) {
  const filePath = getDataPath();
  try {
    fs.writeFileSync(filePath, JSON.stringify(store, null, 2), 'utf-8');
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
