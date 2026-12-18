'use strict';

(() => {
  const api = window.anonymChat;
  const byId = (id) => document.getElementById(id);
  const screens = {
    home: byId('home'),
    pairing: byId('pairing'),
    chat: byId('chat')
  };
  const dialogs = {
    server: byId('server-dialog'),
    scan: byId('scan-dialog'),
    close: byId('close-dialog'),
    guide: byId('guide-dialog')
  };
  const messageInput = byId('message-input');
  const sendButton = byId('send-button');
  const messageList = byId('message-list');
  const messageScroll = byId('message-scroll');
  const video = byId('camera-preview');
  let state = { phase: 'home', invite: null, messages: [], status: null, sending: false };
  let endpoint = 'https://synapsyia.shop';
  let renderedMessages = [];
  let renderedInvite = null;
  let pendingDraft = null;
  let cameraControls = null;
  let scanGeneration = 0;
  let cameraStarting = false;
  let joining = false;
  let importingImage = false;
  let commandPending = false;
  let receivedState = false;
  let disposed = false;

  function showStatus(element, value, error = false) {
    element.textContent = value || '';
    element.hidden = !value;
    element.classList.toggle('error', error);
  }

  function clearQr() {
    const canvas = byId('invite-canvas');
    canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
    renderedInvite = null;
  }

  function renderQr(invite) {
    if (renderedInvite === invite) return;
    clearQr();
    if (!invite) return;
    try {
      window.QRCode.toCanvas(byId('invite-canvas'), invite, {
        errorCorrectionLevel: 'M',
        margin: 4,
        scale: 6,
        color: { dark: '#000000', light: '#ffffff' }
      }, (error) => {
        if (error && state.invite === invite) {
          showStatus(byId('pairing-status'), 'Impossibile generare il codice QR. Chiudi la chat e crea un nuovo invito.', true);
        }
      });
      renderedInvite = invite;
    } catch {
      showStatus(byId('pairing-status'), 'Impossibile generare il codice QR. Chiudi la chat e crea un nuovo invito.', true);
    }
  }

  function renderMessages(messages) {
    const previousCount = renderedMessages.length;
    const nearBottom = messageScroll.scrollHeight - messageScroll.clientHeight - messageScroll.scrollTop < 100;
    const appendOnly = messages.length >= previousCount && renderedMessages.every((message, index) =>
      message.text === messages[index].text && message.outgoing === messages[index].outgoing);
    if (!appendOnly) {
      messageList.replaceChildren();
      renderedMessages = [];
    }
    const additions = messages.slice(renderedMessages.length);
    const fragment = document.createDocumentFragment();
    for (const message of additions) {
      const item = document.createElement('li');
      item.className = message.outgoing ? 'message outgoing' : 'message';
      item.setAttribute('aria-label', `${message.outgoing ? 'Tu' : 'Contatto'}, ${message.text}`);
      item.textContent = message.text;
      fragment.append(item);
    }
    messageList.append(fragment);
    renderedMessages = messages.slice();
    byId('empty-chat').hidden = messages.length > 0;
    if (nearBottom || additions.some((message) => message.outgoing)) {
      requestAnimationFrame(() => { messageScroll.scrollTop = messageScroll.scrollHeight; });
    }
  }

  function updateComposer() {
    messageInput.style.height = 'auto';
    messageInput.style.height = `${Math.min(138, Math.max(50, messageInput.scrollHeight + 2))}px`;
    byId('message-count').textContent = `${messageInput.value.length} / 1200`;
    sendButton.disabled = state.phase !== 'active' || state.sending || commandPending || !messageInput.value.trim();
    sendButton.setAttribute('aria-label', state.sending ? 'Invio in corso' : 'Invia messaggio');
    sendButton.setAttribute('aria-busy', String(state.sending));
  }

  function closeDialogs() {
    for (const dialog of Object.values(dialogs)) {
      if (dialog.open) dialog.close();
    }
  }

  function render(next) {
    if (disposed) return;
    const changedPhase = state.phase !== next.phase;
    const delivered = pendingDraft !== null && next.messages.length > renderedMessages.length &&
      next.messages.some((message, index) => index >= renderedMessages.length && message.outgoing && message.text === pendingDraft);
    state = next;
    document.body.dataset.phase = state.phase;
    screens.home.hidden = state.phase !== 'home';
    screens.pairing.hidden = state.phase !== 'connecting' && state.phase !== 'waiting';
    screens.chat.hidden = state.phase !== 'active';

    if (changedPhase) {
      closeDialogs();
      stopCamera();
      if (state.phase !== 'active') {
        messageInput.value = '';
        messageList.replaceChildren();
        renderedMessages = [];
        pendingDraft = null;
      }
      if (state.phase !== 'waiting') clearQr();
      const focus = state.phase === 'active' ? byId('chat-title') :
        state.phase === 'home' ? byId('create-button') : byId('pairing-title');
      focus.focus({ preventScroll: true });
    }

    showStatus(byId('home-status'), state.phase === 'home' ? state.status : null, true);
    if (state.phase === 'connecting' || state.phase === 'waiting') {
      const hasQr = state.phase === 'waiting' && Boolean(state.invite);
      const verifying = state.phase === 'waiting' && !hasQr;
      byId('pairing-title').textContent = hasQr ? 'In attesa del contatto' :
        verifying ? 'Verifica della connessione' : 'Connessione in corso';
      byId('pairing-description').textContent = hasQr ? 'L’altra persona può scansionare il tuo invito.' :
        verifying ? 'Preparazione della conversazione cifrata…' : 'Preparazione della chat privata…';
      byId('qr-panel').hidden = !hasQr;
      byId('pairing-progress').hidden = hasQr;
      byId('pairing-progress-label').textContent = state.status || (verifying ? 'Verifica delle chiavi…' : 'Connessione al server…');
      showStatus(byId('pairing-status'), hasQr ? state.status : null);
      renderQr(hasQr ? state.invite : null);
      const link = hasQr ? state.link : null;
      byId('link-panel').hidden = !link;
      byId('invite-link').textContent = link || '';
    }
    if (state.phase === 'active') {
      renderMessages(state.messages);
      if (delivered && messageInput.value === pendingDraft) messageInput.value = '';
      if (delivered || !state.sending) pendingDraft = null;
      showStatus(byId('chat-status'), state.status || (state.sending ? 'Invio in corso…' : null), Boolean(state.status));
    }
    updateComposer();
  }

  function openDialog(dialog) {
    if (state.phase !== 'home' && dialog !== dialogs.close && dialog !== dialogs.guide) return;
    if (!dialog.open) dialog.showModal();
  }

  async function runCommand(operation, errorElement, errorMessage) {
    if (commandPending) return;
    commandPending = true;
    byId('server-submit').disabled = true;
    byId('confirm-close-button').disabled = true;
    byId('cancel-button').disabled = true;
    updateComposer();
    try {
      await operation();
    } catch {
      showStatus(errorElement, errorMessage, true);
    } finally {
      commandPending = false;
      byId('server-submit').disabled = false;
      byId('confirm-close-button').disabled = false;
      byId('cancel-button').disabled = false;
      updateComposer();
    }
  }

  function cameraUi(active) {
    video.hidden = !active;
    byId('camera-placeholder').hidden = active;
    byId('camera-stage').classList.toggle('active', active);
    const button = byId('camera-button');
    button.replaceChildren();
    const icon = document.createElement('span');
    icon.className = 'icon icon-camera';
    icon.setAttribute('aria-hidden', 'true');
    button.append(icon, document.createTextNode(active ? 'Ferma fotocamera' : 'Avvia fotocamera'));
    button.setAttribute('aria-pressed', String(active));
  }

  function stopCamera() {
    scanGeneration += 1;
    cameraControls?.stop();
    cameraControls = null;
    const stream = video.srcObject;
    if (stream && typeof stream.getTracks === 'function') {
      for (const track of stream.getTracks()) track.stop();
    }
    video.srcObject = null;
    video.removeAttribute('src');
    cameraStarting = false;
    byId('camera-button').disabled = false;
    cameraUi(false);
  }

  async function joinInvitation(invite) {
    if (joining || state.phase !== 'home' || !dialogs.scan.open) return;
    const link = typeof invite === 'string' && /^https?:\/\/[^/?#]+\/j\/[A-Za-z0-9_-]{22}#[A-Za-z0-9_-]{43}$/i.test(invite);
    if (typeof invite !== 'string' || invite.length > 560 || !(link || invite.startsWith('anonymchat-v2:'))) {
      showStatus(byId('scan-status'), 'Questo codice non è un invito AnonymChat valido.', true);
      return;
    }
    joining = true;
    stopCamera();
    byId('invite-submit').disabled = true;
    showStatus(byId('scan-status'), 'Apertura della conversazione…');
    try {
      await api.join(invite, { tor: byId('scan-tor').checked });
      if (dialogs.scan.open) dialogs.scan.close();
    } catch {
      showStatus(byId('scan-status'), 'Impossibile aprire l’invito. Controlla il codice e riprova.', true);
    } finally {
      joining = false;
      byId('invite-submit').disabled = false;
    }
  }

  async function startCamera() {
    if (cameraControls || cameraStarting) {
      stopCamera();
      showStatus(byId('scan-status'), null);
      return;
    }
    if (joining || importingImage) return;
    const generation = ++scanGeneration;
    cameraStarting = true;
    byId('camera-button').disabled = true;
    showStatus(byId('scan-status'), 'Avvio della fotocamera…');
    try {
      const reader = new window.ZXingBrowser.BrowserQRCodeReader();
      const controls = await reader.decodeFromVideoDevice(undefined, video, (result, error, controls) => {
        if (generation !== scanGeneration || !dialogs.scan.open) {
          controls.stop();
          return;
        }
        if (result) {
          stopCamera();
          controls.stop();
          joinInvitation(result.getText());
        }
      });
      if (generation !== scanGeneration || !dialogs.scan.open) {
        controls.stop();
        return;
      }
      cameraControls = controls;
      cameraUi(true);
      showStatus(byId('scan-status'), 'Inquadra il codice QR per aprire la chat.');
    } catch (error) {
      if (generation !== scanGeneration || !dialogs.scan.open) return;
      stopCamera();
      const message = error?.name === 'NotAllowedError' ?
        'Consenti l’accesso alla fotocamera nelle impostazioni del sistema (su Mac: Privacy e sicurezza › Fotocamera), oppure apri un’immagine QR.' :
        error?.name === 'NotFoundError' ? 'Nessuna fotocamera disponibile. Puoi aprire un’immagine QR o incollare l’invito.' :
          'Impossibile avviare la fotocamera. Puoi aprire un’immagine QR o incollare l’invito.';
      showStatus(byId('scan-status'), message, true);
    } finally {
      if (generation === scanGeneration) {
        cameraStarting = false;
        byId('camera-button').disabled = false;
      }
    }
  }

  async function importQr() {
    if (importingImage || joining) return;
    importingImage = true;
    stopCamera();
    byId('image-button').disabled = true;
    showStatus(byId('scan-status'), null);
    const generation = scanGeneration;
    try {
      const image = await api.readQrImage();
      if (!image || generation !== scanGeneration || !dialogs.scan.open) return;
      showStatus(byId('scan-status'), 'Lettura del codice QR…');
      const reader = new window.ZXingBrowser.BrowserQRCodeReader();
      const result = await reader.decodeFromImageUrl(image);
      if (generation === scanGeneration && dialogs.scan.open) await joinInvitation(result.getText());
    } catch {
      if (generation === scanGeneration && dialogs.scan.open) {
        showStatus(byId('scan-status'), 'Nessun codice QR leggibile. Scegli un’immagine nitida con il codice completo.', true);
      }
    } finally {
      importingImage = false;
      byId('image-button').disabled = false;
    }
  }

  byId('create-button').addEventListener('click', () => {
    byId('server-input').value = endpoint;
    showStatus(byId('server-error'), null);
    openDialog(dialogs.server);
    byId('server-input').focus();
  });

  byId('server-form').addEventListener('submit', (event) => {
    event.preventDefault();
    let candidate;
    try {
      candidate = new URL(byId('server-input').value.trim());
      const onion = /^[a-z2-7]{56}\.onion$/.test(candidate.hostname);
      if (!(candidate.protocol === 'https:' || (onion && candidate.protocol === 'http:')) ||
          candidate.username || candidate.password ||
          candidate.pathname !== '/' || candidate.search || candidate.hash) throw new Error();
      if (onion) byId('server-tor').checked = true;
    } catch {
      showStatus(byId('server-error'), 'Inserisci un indirizzo HTTPS o .onion valido, ad esempio https://chat.esempio.it.', true);
      byId('server-input').focus();
      return;
    }
    endpoint = candidate.origin;
    showStatus(byId('server-error'), null);
    runCommand(async () => {
      await api.create(endpoint, { tor: byId('server-tor').checked });
      if (state.phase === 'home' && state.status && dialogs.server.open) dialogs.server.close();
    }, byId('server-error'), 'Impossibile creare la chat. Riprova.');
  });

  byId('guide-button').addEventListener('click', () => openDialog(dialogs.guide));
  byId('copy-link-button').addEventListener('click', async () => {
    try {
      await api.copyLink();
      byId('copy-link-button').textContent = 'Copiato';
      setTimeout(() => { byId('copy-link-button').textContent = 'Copia link'; }, 2000);
    } catch {
      byId('copy-link-button').textContent = 'Riprova';
    }
  });

  byId('scan-button').addEventListener('click', () => {
    showStatus(byId('scan-status'), null);
    byId('paste-details').open = false;
    byId('invite-input').value = '';
    openDialog(dialogs.scan);
    byId('camera-button').focus();
  });
  byId('camera-button').addEventListener('click', startCamera);
  byId('image-button').addEventListener('click', importQr);
  byId('invite-form').addEventListener('submit', (event) => {
    event.preventDefault();
    joinInvitation(byId('invite-input').value.trim());
  });
  dialogs.scan.addEventListener('close', () => {
    stopCamera();
    byId('invite-input').value = '';
    showStatus(byId('scan-status'), null);
  });

  document.querySelectorAll('[data-close-dialog]').forEach((button) => {
    button.addEventListener('click', () => byId(button.dataset.closeDialog).close());
  });
  byId('close-button').addEventListener('click', () => openDialog(dialogs.close));
  byId('close-form').addEventListener('submit', (event) => {
    event.preventDefault();
    runCommand(() => api.close(), byId('chat-status'), 'Impossibile chiudere la chat. Riprova.');
    dialogs.close.close();
  });
  byId('cancel-button').addEventListener('click', () =>
    runCommand(() => api.close(), byId('pairing-status'), 'Impossibile annullare la connessione. Riprova.'));

  messageInput.addEventListener('input', updateComposer);
  messageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (!sendButton.disabled) byId('message-form').requestSubmit();
    }
  });
  byId('message-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (sendButton.disabled) return;
    const text = messageInput.value;
    if (!text.trim() || text.length > 1200) return;
    pendingDraft = text;
    runCommand(() => api.send(text), byId('chat-status'), 'Impossibile inviare il messaggio. Riprova.');
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || Object.values(dialogs).some((dialog) => dialog.open)) return;
    if (state.phase === 'active') {
      event.preventDefault();
      openDialog(dialogs.close);
    }
  });

  if (!api) {
    showStatus(byId('home-status'), 'Impossibile avviare AnonymChat. Chiudi e riapri l’applicazione.', true);
    byId('create-button').disabled = true;
    byId('scan-button').disabled = true;
    return;
  }
  const unsubscribe = api.onState((next) => {
    receivedState = true;
    render(next);
  });
  api.getState().then((next) => {
    if (!receivedState) render(next);
  }).catch(() => {
    showStatus(byId('home-status'), 'Impossibile avviare AnonymChat. Chiudi e riapri l’applicazione.', true);
  });
  window.addEventListener('beforeunload', () => {
    disposed = true;
    unsubscribe();
    stopCamera();
    clearQr();
    messageInput.value = '';
    byId('invite-input').value = '';
    messageList.replaceChildren();
    pendingDraft = null;
    renderedMessages = [];
  });
})();
