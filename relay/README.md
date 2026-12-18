# Relay AnonymChat

Il relay inoltra i pacchetti tra i due partecipanti. La cifratura e l’autenticazione dei messaggi avvengono sui dispositivi. Il relay gestisce l’indirizzo di connessione, l’identificativo della stanza, l’orario e le dimensioni dei pacchetti. Tiene le stanze e i pacchetti pendenti in memoria e non li registra nei log.

## Avvio

Richiede Node.js 22 o successivo. Dalla cartella `relay`:

```powershell
npm.cmd test
npm.cmd start
```

Il processo ascolta in HTTP solo sull’indirizzo locale `127.0.0.1:8787`. Per collegare i telefoni, esponi il servizio su un URL HTTPS con un certificato attendibile da Android. Puoi usare un reverse proxy sulla stessa macchina. Configuralo per mantenere aperte le richieste fino a 20 secondi, inoltrare l’header `Authorization` e omettere i percorsi delle stanze, i token e i corpi delle richieste dai log. Il proxy è anche il punto in cui applicare limiti di traffico per chi accede dall’esterno.

Per servire HTTPS direttamente con Node.js, imposta `RELAY_CERT` e `RELAY_KEY` ai percorsi PEM della catena del certificato e della chiave. Imposta `RELAY_HOST` all’interfaccia da usare e `RELAY_PORT` alla porta scelta. Verifica l’avvio con `GET /healthz`, che risponde `{"ok":true}`.

## Link d’invito

Oltre al QR, chi crea la chat può chiedere al relay un link monouso (`POST /v1/rooms/<stanza>/link`). Il relay genera un codice casuale e il link ha la forma `https://server/j/<codice>#<chiave>`. La parte dopo `#` contiene la chiave di cifratura: browser e app non la inviano mai al server, quindi il relay conosce solo stanza e token, come già accade con il QR. L’app di chi riceve il link chiama `GET /v1/links/<codice>` e si collega. Il link smette di funzionare appena l’ospite entra nella chat o quando la stanza scade. Aprendo il link in un browser si vede una pagina che spiega come usarlo.

## Durata e limiti

- L’app fa scadere il QR dopo 5 minuti. Il relay elimina le stanze senza ingressi dopo 10 minuti. Dopo il primo ingresso, una stanza dura al massimo 2 ore e può essere chiusa da uno dei partecipanti.
- Il processo ospita fino a 64 stanze simultanee. Ciascun partecipante può inviare fino a 2.048 pacchetti per stanza. La coda in entrata contiene al massimo 64 pacchetti per partecipante, con un limite di 8.192 caratteri Base64url per pacchetto.
- Una richiesta `GET` consegna i pacchetti in entrata in ordine. Il cursore `after` conferma i pacchetti fino alla sequenza indicata. Ogni direzione può avere salti nella sequenza perché il contatore è condiviso dalla stanza. Il relay conserva i pacchetti fino alla conferma o alla chiusura della stanza.
- Un riavvio del relay chiude tutte le stanze. Configura un singolo processo per indirizzo HTTPS.

## Massima privacy: relay come servizio onion di Tor

Pubblicando il relay come servizio onion, né il relay né chi osserva la rete conoscono l’indirizzo IP dei partecipanti, e nemmeno quello del server. Non serve un dominio né un certificato: l’indirizzo `.onion` è esso stesso la chiave pubblica del servizio.

1. Installa Tor sul server (`apt install tor` su Debian/Ubuntu e Raspberry Pi OS).
2. Aggiungi a `/etc/tor/torrc`:

   ```
   HiddenServiceDir /var/lib/tor/anonymchat/
   HiddenServicePort 80 127.0.0.1:8787
   ```

3. Riavvia Tor e leggi l’indirizzo con `sudo cat /var/lib/tor/anonymchat/hostname`.
4. Avvia il relay senza TLS sull’indirizzo locale (`npm start`, che ascolta su `127.0.0.1:8787`).
5. Nelle app usa `http://<indirizzo>.onion` come server. Le app attivano Tor da sole: su Windows serve Tor Browser aperto, su Android serve Orbot avviato.

Conserva una copia di `/var/lib/tor/anonymchat/`: contiene la chiave dell’indirizzo onion.
