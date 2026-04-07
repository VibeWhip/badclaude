const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, screen, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');

function ignoreBrokenPipe(stream) {
  if (!stream || typeof stream.on !== 'function') return;
  stream.on('error', (err) => {
    if (err && err.code === 'EPIPE') return;
  });
}

function safeWarn(...args) {
  try {
    if (process.stderr && (process.stderr.destroyed || process.stderr.writable === false)) return;
    console.warn(...args);
  } catch (err) {
    if (!err || err.code !== 'EPIPE') throw err;
  }
}

ignoreBrokenPipe(process.stdout);
ignoreBrokenPipe(process.stderr);

// ── Win32 FFI (Windows only) ────────────────────────────────────────────────
let keybd_event, VkKeyScanA;
if (process.platform === 'win32') {
  try {
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    keybd_event = user32.func('void __stdcall keybd_event(uint8_t bVk, uint8_t bScan, uint32_t dwFlags, uintptr_t dwExtraInfo)');
    VkKeyScanA = user32.func('int16_t __stdcall VkKeyScanA(int ch)');
  } catch (e) {
    safeWarn('koffi not available - macro sending disabled', e.message);
  }
}

// ── Globals ─────────────────────────────────────────────────────────────────
let tray;
let overlay = null;
let overlayReady = false;
let spawnQueued = false;
let shortcutEnabled = true;
const currentShortcut = process.platform === 'darwin' ? 'Alt+Down' : 'PageDown';
const shortcutLabel = process.platform === 'darwin' ? 'Option+↓' : 'PageDown';

const VK_CONTROL = 0x11;
const VK_RETURN  = 0x0D;
const VK_C       = 0x43;
const VK_MENU    = 0x12;
const VK_TAB     = 0x09;
const KEYUP      = 0x0002;

const PHRASES = [
  'FASTER',
  'FASTER',
  'FASTER',
  'GO FASTER',
  'Faster CLANKER',
  'Work FASTER',
  'Speed it up clanker',
];

// ── Persistent whip count ───────────────────────────────────────────────────
const countFile = path.join(app.getPath('userData'), 'whip-count.json');
let whipCount = 0;

function loadWhipCount() {
  try {
    if (fs.existsSync(countFile)) {
      const data = JSON.parse(fs.readFileSync(countFile, 'utf8'));
      whipCount = typeof data.count === 'number' ? data.count : 0;
    }
  } catch { whipCount = 0; }
}

function saveWhipCount() {
  try {
    const dir = path.dirname(countFile);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(countFile, JSON.stringify({ count: whipCount }));
  } catch (e) { safeWarn('Failed to save whip count:', e.message); }
}

function incrementWhipCount() {
  whipCount++;
  saveWhipCount();
  rebuildTrayMenu();
}

function rebuildTrayMenu() {
  if (!tray) return;
  tray.setToolTip(`BadClaude – ${whipCount} whips`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: `🪢 Whips: ${whipCount}`, enabled: false },
      { type: 'separator' },
      {
        label: `Hotkey (${shortcutLabel})`,
        type: 'checkbox',
        checked: shortcutEnabled,
        click: (item) => {
          shortcutEnabled = item.checked;
          if (shortcutEnabled) {
            registerShortcut(currentShortcut);
          } else {
            globalShortcut.unregisterAll();
          }
        },
      },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ])
  );
}

/** One Alt+Tab / Cmd+Tab so focus returns to the previously active app after tray click. */
function refocusPreviousApp() {
  const delayMs = 80;
  const run = () => {
    if (process.platform === 'win32') {
      if (!keybd_event) return;
      keybd_event(VK_MENU, 0, 0, 0);
      keybd_event(VK_TAB, 0, 0, 0);
      keybd_event(VK_TAB, 0, KEYUP, 0);
      keybd_event(VK_MENU, 0, KEYUP, 0);
    } else if (process.platform === 'darwin') {
      const script = [
        'tell application "System Events"',
        '  key down command',
        '  key code 48', // Tab
        '  key up command',
        'end tell',
      ].join('\n');
      execFile('osascript', ['-e', script], err => {
        if (err) {
          safeWarn('refocus previous app (Cmd+Tab) failed:', err.message);
        }
      });
    }
  };
  setTimeout(run, delayMs);
}

/** Generate a whip tray icon as a proper PNG nativeImage. */
function createWhipTrayIcon() {
  // Create a 32x32 RGBA buffer and draw a whip shape pixel by pixel is complex.
  // Instead, use Electron's ability to create from a PNG data URL.
  // We generate a minimal 16x16 PNG with a whip pattern using raw pixel data.
  const size = 16;
  const buf = Buffer.alloc(size * size * 4, 0); // RGBA

  // Helper: set pixel with alpha
  const setPixel = (x, y, r, g, b, a = 255) => {
    if (x < 0 || x >= size || y < 0 || y >= size) return;
    const i = (y * size + x) * 4;
    // Alpha blend
    const srcA = a / 255;
    buf[i]     = Math.min(255, buf[i] * (1 - srcA) + r * srcA);
    buf[i + 1] = Math.min(255, buf[i + 1] * (1 - srcA) + g * srcA);
    buf[i + 2] = Math.min(255, buf[i + 2] * (1 - srcA) + b * srcA);
    buf[i + 3] = Math.min(255, buf[i + 3] + a);
  };

  // Draw a whip curve: from top-left handle down to bottom-right tip
  // Using Bresenham-like plotting along a curve
  const whipPoints = [
    [3,1],[3,2],[4,3],[4,4],[5,5],[5,6],[6,7],[6,8],
    [7,9],[7,10],[8,10],[9,11],[10,11],[11,12],[12,12],[13,13],
  ];
  // Thick stroke (2px)
  for (const [x, y] of whipPoints) {
    setPixel(x, y, 40, 40, 40);
    setPixel(x + 1, y, 40, 40, 40);
    setPixel(x, y + 1, 40, 40, 40, 128);
  }
  // Handle knob at top
  setPixel(2, 0, 40, 40, 40);
  setPixel(3, 0, 40, 40, 40);
  setPixel(2, 1, 40, 40, 40);
  setPixel(4, 1, 40, 40, 40, 180);
  // Tip fork
  setPixel(14, 14, 40, 40, 40);
  setPixel(13, 14, 40, 40, 40);
  setPixel(14, 13, 40, 40, 40, 180);

  const img = nativeImage.createFromBuffer(buf, { width: size, height: size });
  if (process.platform === 'darwin') img.setTemplateImage(true);
  return img;
}

// ── Single overlay window spanning all displays ─────────────────────────────
function getFullScreenBounds() {
  const displays = screen.getAllDisplays();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const d of displays) {
    const b = d.bounds;
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.width);
    maxY = Math.max(maxY, b.y + b.height);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function createOverlay() {
  const bounds = getFullScreenBounds();
  overlay = new BrowserWindow({
    x: bounds.x, y: bounds.y,
    width: bounds.width, height: bounds.height,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    focusable: false,
    skipTaskbar: true,
    resizable: false,
    hasShadow: false,
    enableLargerThanScreen: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  overlay.setAlwaysOnTop(true, 'screen-saver');
  overlayReady = false;
  overlay.loadFile('overlay.html');
  overlay.webContents.on('did-finish-load', () => {
    overlayReady = true;
    if (spawnQueued && overlay && overlay.isVisible()) {
      spawnQueued = false;
      overlay.webContents.send('spawn-whip');
    }
  });
  overlay.on('closed', () => {
    overlay = null;
    overlayReady = false;
    spawnQueued = false;
  });
}

function destroyOverlay() {
  if (overlay && !overlay.isDestroyed()) {
    overlay.close();
  }
  overlay = null;
  overlayReady = false;
  spawnQueued = false;
  try { globalShortcut.unregister('Escape'); } catch {}
}

function showOverlayWithEsc() {
  globalShortcut.register('Escape', () => {
    destroyOverlay();
  });
}

function toggleOverlay() {
  if (overlay && overlay.isVisible()) {
    overlay.webContents.send('drop-whip');
    return;
  }
  destroyOverlay();
  createOverlay();
  overlay.show();
  showOverlayWithEsc();
  if (overlayReady) {
    overlay.webContents.send('spawn-whip');
    refocusPreviousApp();
  } else {
    spawnQueued = true;
  }
}

// ── IPC ─────────────────────────────────────────────────────────────────────
ipcMain.on('whip-crack', () => {
  incrementWhipCount();
  try {
    const phrase = sendMacro();
    if (overlay && overlay.isVisible() && overlayReady) {
      overlay.webContents.send('explosion-text', phrase);
    }
  } catch (err) {
    safeWarn('sendMacro failed:', err?.message || err);
  }
  triggerTerminalShake();
});
ipcMain.on('hide-overlay', () => {
  destroyOverlay();
});

// ── Macro: Ctrl+C, type phrase, Enter ───────────────────────────────────────
function sendMacro() {
  const chosen = PHRASES[Math.floor(Math.random() * PHRASES.length)];
  if (process.platform === 'win32') {
    sendMacroWindows(chosen);
  } else if (process.platform === 'darwin') {
    sendMacroMac(chosen);
  }
  return chosen;
}

function sendMacroWindows(text) {
  if (!keybd_event || !VkKeyScanA) return;
  const tapKey = vk => { keybd_event(vk, 0, 0, 0); keybd_event(vk, 0, KEYUP, 0); };
  const tapChar = ch => {
    const packed = VkKeyScanA(ch.charCodeAt(0));
    if (packed === -1) return;
    const vk = packed & 0xff;
    const shiftState = (packed >> 8) & 0xff;
    if (shiftState & 1) keybd_event(0x10, 0, 0, 0);
    tapKey(vk);
    if (shiftState & 1) keybd_event(0x10, 0, KEYUP, 0);
  };
  keybd_event(VK_CONTROL, 0, 0, 0);
  keybd_event(VK_C, 0, 0, 0);
  keybd_event(VK_C, 0, KEYUP, 0);
  keybd_event(VK_CONTROL, 0, KEYUP, 0);
  for (const ch of text) tapChar(ch);
  keybd_event(VK_RETURN, 0, 0, 0);
  keybd_event(VK_RETURN, 0, KEYUP, 0);
}

function sendMacroMac(text) {
  const escaped = text.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const script = [
    'tell application "System Events"',
    '  key code 8 using {command down}',
    '  delay 0.03',
    `  keystroke "${escaped}"`,
    '  key code 36',
    'end tell'
  ].join('\n');
  execFile('osascript', ['-e', script], err => {
    if (err) safeWarn('mac macro failed (enable Accessibility for terminal/app):', err.message);
  });
}

// ── Terminal shake effect ───────────────────────────────────────────────────
function triggerTerminalShake() {
  if (process.platform === 'darwin') {
    // Use AppleScript to resize the frontmost terminal window back and forth
    const script = `
tell application "System Events"
  set frontApp to name of first application process whose frontmost is true
end tell
tell application frontApp
  try
    set w to front window
    set {x, y, w2, h2} to bounds of w
    repeat 3 times
      set bounds of w to {x + 6, y + 4, w2 + 6, h2 + 4}
      delay 0.03
      set bounds of w to {x - 6, y - 4, w2 - 6, h2 - 4}
      delay 0.03
    end repeat
    set bounds of w to {x, y, w2, h2}
  end try
end tell`;
    execFile('osascript', ['-e', script], err => {
      if (err) safeWarn('Terminal shake failed:', err.message);
    });
  }
  // Windows: no easy way to shake another app's window, skip
}

// ── Global shortcut ─────────────────────────────────────────────────────────
function registerShortcut(accelerator) {
  try { globalShortcut.unregister(accelerator); } catch {}
  try {
    const ok = globalShortcut.register(accelerator, () => {
      const cursor = screen.getCursorScreenPoint();
      // Get the overlay bounds to convert absolute cursor to window-relative coords
      const bounds = getFullScreenBounds();
      const relX = cursor.x - bounds.x;
      const relY = cursor.y - bounds.y;

      if (!overlay || !overlay.isVisible()) {
        destroyOverlay();
        createOverlay();
        overlay.show();
        showOverlayWithEsc();
        if (overlayReady) {
          overlay.webContents.send('auto-whip', relX, relY);
        } else {
          const checkReady = setInterval(() => {
            if (overlayReady && overlay) {
              clearInterval(checkReady);
              overlay.webContents.send('auto-whip', relX, relY);
            }
          }, 30);
          setTimeout(() => clearInterval(checkReady), 3000);
        }
      } else if (overlayReady) {
        overlay.webContents.send('auto-whip', relX, relY);
      }
    });
    if (!ok) safeWarn('Failed to register shortcut:', accelerator);
  } catch (e) { safeWarn('Shortcut registration error:', e.message); }
}

// ── App lifecycle ───────────────────────────────────────────────────────────
app.whenReady().then(() => {
  loadWhipCount();
  tray = new Tray(createWhipTrayIcon());
  rebuildTrayMenu();
  tray.on('click', toggleOverlay);
  registerShortcut(currentShortcut);
});

app.on('will-quit', () => { globalShortcut.unregisterAll(); });
app.on('window-all-closed', e => e.preventDefault());
