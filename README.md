# AnonymChat

App Android e Windows in italiano per chat testuali 1:1 senza account. Una persona crea un invito QR e l’altra lo inquadra nell’app. Il QR scade dopo cinque minuti e va mostrato direttamente alla persona con cui si vuole chattare.

La versione Windows si trova nella cartella [windows](windows/README.md). Include la lettura del QR dalla webcam, da un’immagine o da un invito incollato.

## Compilazione e avvio

1. Apri la cartella in Android Studio. Usa JDK 17 o 21, Android SDK 35 e Build Tools 34.0.0.
2. Su Windows, esegui `./gradlew.bat :app:assembleDebug :app:testDebugUnitTest` da PowerShell. Su macOS e Linux, esegui `sh gradlew :app:assembleDebug :app:testDebugUnitTest`. L’APK di prova è in `app/build/outputs/apk/debug/app-debug.apk` e richiede Android 13 o successivo.
3. Installa l’APK su due telefoni. Avvia il [relay](relay/README.md) su un indirizzo HTTPS raggiungibile da entrambi, con un certificato attendibile per Android.
4. Sul primo telefono premi **Crea invito QR** e inserisci l’indirizzo HTTPS del relay. Sul secondo premi **Scansiona il QR** e inquadra l’invito. Quando si apre la chat, puoi scrivere il primo messaggio.

## Cifratura e durata

Il segreto di invito è generato sul telefono e passa al destinatario tramite QR. La sessione usa `Noise_NNpsk0_25519_AESGCM_SHA256`, con chiavi X25519 effimere, conferma reciproca e autenticazione dei messaggi. Il relay inoltra i pacchetti cifrati. Può osservare indirizzi IP, orari e dimensioni dei pacchetti.

L’app mantiene la conversazione in memoria durante la sessione e disabilita gli screenshot nelle sue schermate. Un dispositivo compromesso o una persona che ottiene una copia dell’invito prima dell’abbinamento può compromettere la riservatezza. L’implementazione non ha ancora un audit indipendente. Usa `node --test relay/server.test.js` per verificare il comportamento del relay.

## Grafica

Le schermate riprendono i telefoni dell’infografica fornita. Con ImageGen ho ricreato due risorse a partire dal riferimento.

- [Cappuccio](app/src/main/res/drawable-nodpi/anonymchat_hood.png) · Ricostruisci il cappuccio angolare con la maschera bianca, il bordo sinistro ciano e quello destro viola. Isolalo su fondo trasparente.
- [Scie](app/src/main/res/drawable-nodpi/anonymchat_streaks.png) · Ricrea le scie curve ciano e viola del telefono centrale su uno sfondo blu notte panoramico.
