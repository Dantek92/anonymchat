import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, protocol, session } from 'electron';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChatController } from './chat-controller.mjs';

const ROOT = fileURLToPath(new URL('../renderer/', import.meta.url));
const APP_URL = 'anonymchat://app/index.html';
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "media-src 'self' blob:",
  "connect-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join('; ');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
};

// Chromium keeps profile data in userData. Point it at a throwaway folder that is erased on exit,
// so no cache, cookies, logs or crash dumps from a chat remain under %APPDATA%.
const PROFILE_PREFIX = 'anonymchat-';
const STALE_PROFILE_MS = 3 * 60 * 60_000;
function removeStaleProfiles() {
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(PROFILE_PREFIX)) continue;
    const folder = path.join(tmpdir(), name);
    try {
      if (Date.now() - statSync(folder).mtimeMs > STALE_PROFILE_MS) rmSync(folder, { recursive: true, force: true });
    } catch {
      // Another instance may still be using it.
    }
  }
}
try { removeStaleProfiles(); } catch { /* best effort */ }
const PROFILE = mkdtempSync(path.join(tmpdir(), PROFILE_PREFIX));
app.setPath('userData', PROFILE);
app.setPath('sessionData', PROFILE);
app.setPath('crashDumps', path.join(PROFILE, 'crash'));
app.commandLine.appendSwitch('disk-cache-size', '1');
app.on('quit', () => {
  try { rmSync(PROFILE, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ }
});

protocol.registerSchemesAsPrivileged([{
  scheme: 'anonymchat',
  privileges: { standard: true, secure: true, supportFetchAPI: true }
}]);

let window;
let controller;
let closing = false;
let imageDialog = false;

function trusted(event) {
  return window && !window.isDestroyed()
    && event.sender === window.webContents
    && event.senderFrame === window.webContents.mainFrame
    && event.senderFrame.url === APP_URL;
}

function handle(channel, callback) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!trusted(event)) throw new Error('Richiesta non autorizzata.');
    return callback(...args);
  });
}

async function serve(request) {
  try {
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.host !== 'app' || url.search || url.hash) {
      return new Response(null, { status: 404 });
    }
    const file = path.resolve(ROOT, `.${decodeURIComponent(url.pathname)}`);
    if (!file.startsWith(ROOT) || !MIME[path.extname(file)]) return new Response(null, { status: 404 });
    const body = await readFile(file);
    return new Response(body, {
      headers: {
        'Content-Type': MIME[path.extname(file)],
        'Content-Security-Policy': CSP,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      }
    });
  } catch {
    return new Response(null, { status: 404 });
  }
}

function validOptions(value) {
  if (value === undefined) return { tor: false };
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key) => key !== 'tor') || typeof value.tor !== 'boolean') {
    throw new Error('Valore non valido.');
  }
  return { tor: value.tor };
}

function forgetClipboard(text) {
  // A pasted invite stays in the clipboard otherwise. Clear it once it has been used.
  try {
    if (clipboard.readText().trim() === text.trim()) clipboard.clear();
  } catch {
    // The clipboard can be locked by another program.
  }
}

function validString(value, maxLength) {
  if (typeof value !== 'string' || value.length > maxLength) throw new Error('Valore non valido.');
  return value;
}

async function readQrImage() {
  if (imageDialog) return null;
  imageDialog = true;
  try {
    const result = await dialog.showOpenDialog(window, {
      title: 'Apri un’immagine con il codice QR',
      properties: ['openFile'],
      filters: [{ name: 'Immagini', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }]
    });
    if (result.canceled || !result.filePaths.length) return null;
    const info = await stat(result.filePaths[0]);
    if (!info.isFile() || info.size > 12 * 1024 * 1024) throw new Error('Scegli un’immagine fino a 12 MB.');
    const bytes = await readFile(result.filePaths[0]);
    if (bytes.length > 12 * 1024 * 1024) throw new Error('Scegli un’immagine fino a 12 MB.');
    let mime;
    if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) mime = 'image/png';
    else if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) mime = 'image/jpeg';
    else if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') mime = 'image/webp';
    else if (bytes.toString('ascii', 0, 2) === 'BM') mime = 'image/bmp';
    else throw new Error('Formato immagine non riconosciuto.');
    return `data:${mime};base64,${bytes.toString('base64')}`;
  } finally {
    imageDialog = false;
  }
}

app.whenReady().then(async () => {
  // macOS needs an application menu for Cmd+Q and for copy and paste in text fields.
  Menu.setApplicationMenu(process.platform === 'darwin'
    ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }])
    : null);
  const privateSession = session.fromPartition('anonymchat-private', { cache: false });
  await privateSession.protocol.handle('anonymchat', serve);
  privateSession.setPermissionCheckHandler((contents, permission, origin, details) =>
    contents === window?.webContents && permission === 'media'
    && origin === 'anonymchat://app' && details.mediaType === 'video');
  privateSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(contents === window?.webContents && contents.getURL() === APP_URL
      && permission === 'media' && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'video');
  });
  privateSession.on('will-download', (event) => event.preventDefault());
  privateSession.webRequest.onBeforeRequest((details, callback) => {
    const allowed = details.url.startsWith('anonymchat://app/')
      || details.url.startsWith('data:') || details.url.startsWith('blob:');
    callback({ cancel: !allowed });
  });

  window = new BrowserWindow({
    title: 'AnonymChat',
    width: 1000,
    height: 820,
    minWidth: 740,
    minHeight: 680,
    backgroundColor: '#020617',
    autoHideMenuBar: true,
    show: false,
    icon: path.join(ROOT, 'assets/anonymchat_hood.png'),
    webPreferences: {
      preload: fileURLToPath(new URL('preload.cjs', import.meta.url)),
      session: privateSession,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      devTools: !app.isPackaged,
      spellcheck: false
    }
  });
  window.setContentProtection(true);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  let copiedLink = null;
  controller = new ChatController((state) => {
    // Once the chat starts, or ends, a copied link is useless: take it out of the clipboard.
    if (copiedLink && state.phase !== 'waiting') {
      forgetClipboard(copiedLink);
      copiedLink = null;
    }
    if (!window.isDestroyed()) window.webContents.send('chat:state', state);
  });

  handle('chat:get-state', () => controller.getState());
  handle('chat:create', (endpoint, options) => controller.create(validString(endpoint, 240), validOptions(options)));
  handle('chat:join', (invite, options) => {
    const value = validString(invite, 560);
    forgetClipboard(value);
    return controller.join(value, validOptions(options));
  });
  handle('chat:send', (text) => controller.send(validString(text, 1200)));
  handle('chat:close', () => { controller.close(); });
  handle('chat:copy-link', () => {
    const { phase, link } = controller.getState();
    if (phase !== 'waiting' || !link) throw new Error('Nessun link da copiare.');
    clipboard.writeText(link);
    copiedLink = link;
  });
  handle('chat:read-qr-image', readQrImage);

  window.on('close', (event) => {
    if (closing) return;
    event.preventDefault();
    (async () => {
      if (controller.getState().phase !== 'home') {
        const choice = await dialog.showMessageBox(window, {
          type: 'question',
          title: 'Chiudi AnonymChat',
          message: 'Chiudere la chat e uscire?',
          detail: 'La conversazione verrà rimossa da questo PC.',
          buttons: ['Resta nella chat', 'Chiudi'],
          defaultId: 0,
          cancelId: 0,
          noLink: true
        });
        if (choice.response !== 1) return;
      }
      closing = true;
      await controller.shutdown();
      window.destroy();
      app.quit();
    })().catch(() => { closing = true; window.destroy(); app.quit(); });
  });
  window.webContents.once('render-process-gone', () => { controller.close(); });
  window.once('ready-to-show', () => window.show());
  await window.loadURL(APP_URL);
}).catch(() => {
  dialog.showErrorBox('AnonymChat', 'Impossibile avviare l’applicazione. Chiudi e riapri AnonymChat.');
  app.quit();
});
