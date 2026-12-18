# AnonymChat per Windows

App desktop in italiano per conversazioni testuali 1:1, con invito QR e cifratura end-to-end. Richiede Windows 10 o Windows 11 a 64 bit e una connessione Internet. Il formato dell’invito e la cifratura sono compatibili con il progetto Android presente in questa cartella.

## Avvio dell’eseguibile

Apri `dist/AnonymChat-0.1.0-Windows-x64.exe`. La versione portatile si avvia senza installazione e senza privilegi di amministratore. Questa build di prova è priva di firma digitale. Windows può mostrare un avviso di autore sconosciuto.

Per usare l’archivio ZIP, estrai l’intera cartella e apri `AnonymChat.exe` mantenendo accanto le altre cartelle e librerie estratte.

## Aprire una chat

1. Avvia il [relay](../relay/README.md) su un indirizzo HTTPS con un certificato attendibile, raggiungibile da entrambi i dispositivi.
2. Sul primo dispositivo premi **Crea invito QR**, verifica l’indirizzo HTTPS preimpostato `https://synapsyia.shop` e mostra il QR alla persona con cui vuoi parlare. Il collegamento richiede che DNS, certificato e relay siano attivi sul dominio.
3. Sul secondo premi **Scansiona il QR**. Puoi usare la webcam, aprire un’immagine del QR oppure incollare un invito ricevuto.
4. Quando si apre la chat, scrivi e premi **Invio**. **Maiusc + Invio** aggiunge una nuova riga.
5. **Chiudi chat** termina la sessione. Per riprendere, crea un nuovo invito.

Il QR scade dopo cinque minuti. Chi lo possiede prima dell’abbinamento può tentare di entrare nella conversazione, quindi condividilo direttamente con il destinatario.

## Compilare dal sorgente

Installa Node.js 22.12 o successivo. Dalla cartella `windows`, esegui i seguenti comandi.

```powershell
npm.cmd ci
node node_modules/electron/install.js
npm.cmd test
npm.cmd start
```

Per generare l’eseguibile portatile e lo ZIP, esegui `npm.cmd run dist`. Le dipendenze QR vengono incluse localmente nel pacchetto. L’app può mostrare l’interfaccia anche senza collegarsi a Internet.

## Riservatezza

La sessione usa `Noise_NNpsk0_25519_AESGCM_SHA256` con chiavi effimere. I messaggi e le chiavi vengono tenuti in memoria per la durata della conversazione. Il relay riceve pacchetti cifrati e può osservare indirizzi IP, orari e dimensioni. La finestra usa la protezione dalla cattura offerta da Windows.

La sicurezza assoluta al 100% non può essere garantita. Un PC compromesso, un’altra persona davanti allo schermo o una copia del QR possono compromettere la riservatezza. Questa implementazione richiede un audit indipendente prima di un impiego con informazioni sensibili.
