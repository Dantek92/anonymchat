package it.anonymchat

import it.anonymchat.crypto.SecureSession
import java.io.IOException
import java.security.GeneralSecurityException
import javax.net.ssl.SSLException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal enum class ChatPhase { HOME, CONNECTING, WAITING, ACTIVE }

internal data class ChatMessage(val text: String, val outgoing: Boolean)

internal data class ChatState(
    val phase: ChatPhase,
    val invite: String? = null,
    val link: String? = null,
    val messages: List<ChatMessage> = emptyList(),
    val status: String? = null,
    val sending: Boolean = false
)

/** The activity calls this controller on the main thread. Relay requests run on the IO dispatcher. */
internal class ChatController(private val onState: (ChatState) -> Unit) {
    private val lifecycle = SupervisorJob()
    private val scope = CoroutineScope(lifecycle + Dispatchers.Main.immediate)
    private var state = ChatState(ChatPhase.HOME)
    private var room: Room? = null
    private var roomJob: Job? = null
    private var sendJob: Job? = null
    private var expiryJob: Job? = null
    private var linkJob: Job? = null

    fun create(endpoint: String, tor: Boolean = false) {
        if (state.phase != ChatPhase.HOME) return
        val url = try {
            httpsEndpoint(endpoint.trim())
        } catch (_: Exception) {
            publish(ChatState(ChatPhase.HOME, status = "Inserisci l’indirizzo HTTPS del server."))
            return
        }
        val invitation = Invitation(
            url, encodeBase64(randomBytes(16)), encodeBase64(randomBytes(32)),
            randomBytes(32), System.currentTimeMillis()
        )
        start(invitation, SecureSession.Role.CREATOR, tor)
    }

    fun join(invite: String, tor: Boolean = false) {
        if (state.phase != ChatPhase.HOME) return
        if (isInvitationLink(invite)) {
            joinLink(invite, tor)
            return
        }
        val invitation = try {
            Invitation.parse(invite, System.currentTimeMillis())
        } catch (_: InvitationExpiredException) {
            publish(ChatState(ChatPhase.HOME, status = EXPIRED))
            return
        } catch (_: Exception) {
            publish(ChatState(ChatPhase.HOME, status = "Questo codice non è un invito AnonymChat valido."))
            return
        }
        start(invitation, SecureSession.Role.GUEST, tor)
    }

    private fun joinLink(value: String, tor: Boolean) {
        val link = try {
            parseLink(value)
        } catch (_: Exception) {
            publish(ChatState(ChatPhase.HOME, status = "Questo link non è un invito AnonymChat valido."))
            return
        }
        val viaTor = tor || isOnionEndpoint(link.endpoint)
        publish(ChatState(
            ChatPhase.CONNECTING,
            status = if (viaTor) "Apertura del link tramite Tor…" else "Apertura del link…"
        ))
        linkJob = scope.launch {
            val invitation = try {
                var resolved: ResolvedLink? = null
                retryRelay { resolved = resolveLink(link.endpoint, link.code, viaTor) }
                val details = checkNotNull(resolved)
                // Re-encode and parse, so a link passes exactly the same checks as a QR code, expiry included.
                Invitation.parse(
                    Invitation(link.endpoint, details.room, details.guestToken, link.secret, details.issuedAt).encode(),
                    System.currentTimeMillis()
                )
            } catch (error: CancellationException) {
                throw error
            } catch (_: InvitationExpiredException) {
                publish(ChatState(ChatPhase.HOME, status = EXPIRED))
                return@launch
            } catch (error: RelayHttpException) {
                publish(ChatState(ChatPhase.HOME, status = if (error.status == 404) LINK_USED else errorMessage(error)))
                return@launch
            } catch (error: Exception) {
                publish(ChatState(ChatPhase.HOME, status = errorMessage(error)))
                return@launch
            } finally {
                link.secret.fill(0)
            }
            linkJob = null
            state = ChatState(ChatPhase.HOME)
            start(invitation, SecureSession.Role.GUEST, viaTor)
        }
    }

    private fun start(invitation: Invitation, role: SecureSession.Role, tor: Boolean) {
        val creator = role == SecureSession.Role.CREATOR
        // An onion relay is reachable only through Tor, so the choice is made for the user.
        val viaTor = tor || isOnionEndpoint(invitation.endpoint)
        val token = if (creator) encodeBase64(randomBytes(32)) else invitation.guestToken
        val qr = if (creator) invitation.encode() else null
        // The link secret must be copied before the invitation secret is wiped below.
        val linkSecret = if (creator) invitation.secret.copyOf() else null
        val crypto = try {
            SecureSession(role, decodeBase64(invitation.room), invitation.secret)
        } catch (_: GeneralSecurityException) {
            publish(ChatState(ChatPhase.HOME, status = "Impossibile avviare la cifratura su questo dispositivo."))
            return
        } finally {
            invitation.secret.fill(0)
        }
        val session = Room(RelayClient(invitation.endpoint, invitation.room, token, viaTor), crypto)
        room = session
        publish(ChatState(
            ChatPhase.CONNECTING,
            status = if (viaTor) "Connessione tramite Tor…" else "Connessione al server…"
        ))
        expiryJob = scope.launch {
            delay(invitation.remainingMillis(System.currentTimeMillis()))
            if (room === session && state.phase != ChatPhase.ACTIVE) end(EXPIRED)
        }
        roomJob = scope.launch {
            try {
                retryRelay {
                    if (creator) session.relay.create(invitation.guestToken) else session.relay.join()
                }
                session.opened = true
                if (!creator) post(session, crypto.startHandshake())
                val link = linkSecret?.let { secret ->
                    try {
                        val code = withContext(Dispatchers.IO) {
                            session.relay.createLink(invitation.guestToken, invitation.issuedAt)
                        }
                        encodeLink(invitation.endpoint, code, secret)
                    } catch (error: CancellationException) {
                        throw error
                    } catch (_: Exception) {
                        // Relays without link support still work with the QR code.
                        null
                    } finally {
                        secret.fill(0)
                    }
                }
                publish(ChatState(
                    ChatPhase.WAITING,
                    invite = qr,
                    link = link,
                    status = if (creator) null else "Verifica della connessione cifrata…"
                ))
                receive(session)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (room === session) end(errorMessage(error))
            }
        }
    }

    private suspend fun receive(session: Room) {
        var after = 0L
        var failures = 0
        while (true) {
            val packets = try {
                withContext(Dispatchers.IO) { session.relay.poll(after) }
            } catch (error: IOException) {
                if (!retryable(error) || ++failures >= 5) throw error
                publish(state.copy(status = RECONNECTING))
                delay(700L * failures)
                continue
            }
            failures = 0
            if (state.status == RECONNECTING) publish(state.copy(status = null))
            val incoming = mutableListOf<ChatMessage>()
            for (packet in packets) {
                if (session.crypto.isReady) {
                    incoming.add(ChatMessage(session.crypto.decrypt(packet.bytes), outgoing = false))
                } else {
                    val reply = session.crypto.receiveHandshake(packet.bytes)
                    if (reply != null) post(session, reply)
                    if (session.crypto.isReady) {
                        expiryJob?.cancel()
                        expiryJob = null
                        publish(ChatState(ChatPhase.ACTIVE))
                    }
                }
                after = packet.sequence
            }
            if (incoming.isNotEmpty()) publish(state.copy(messages = state.messages + incoming))
            if (packets.isEmpty()) delay(250)
        }
    }

    fun send(text: String) {
        val session = room ?: return
        if (state.phase != ChatPhase.ACTIVE || state.sending || text.isBlank()) return
        if (text.length > 1200 || text.toByteArray(Charsets.UTF_8).size > SecureSession.MAX_MESSAGE_BYTES) {
            publish(state.copy(status = "Il messaggio è troppo lungo."))
            return
        }
        publish(state.copy(status = null, sending = true))
        sendJob = scope.launch {
            try {
                post(session, session.crypto.encrypt(text))
                publish(state.copy(messages = state.messages + ChatMessage(text, outgoing = true), sending = false))
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (room === session) end(errorMessage(error))
            }
        }
    }

    private suspend fun post(session: Room, packet: ByteArray) {
        val id = encodeBase64(randomBytes(16))
        val payload = encodeBase64(packet)
        retryRelay { session.relay.post(id, payload) }
    }

    private suspend fun retryRelay(request: () -> Unit) {
        repeat(3) { attempt ->
            try {
                withContext(Dispatchers.IO) { request() }
                return
            } catch (error: IOException) {
                if (attempt == 2 || !retryable(error)) throw error
                delay(500L * (attempt + 1))
            }
        }
    }

    private fun retryable(error: IOException): Boolean = when (error) {
        is SSLException, is TorUnavailableException -> false
        is RelayHttpException -> error.status == 429 || error.status in 500..599
        else -> true
    }

    private fun errorMessage(error: Exception): String = when (error) {
        is GeneralSecurityException -> "Verifica della cifratura fallita. La chat è stata chiusa."
        is TorUnavailableException -> "Tor non è attivo. Apri Orbot, avvialo e riprova."
        is SSLException -> "Verifica il certificato HTTPS del server."
        is RelayHttpException -> when (error.status) {
            404, 410 -> "La chat è stata chiusa o l’invito è scaduto."
            429 -> "Il server ha raggiunto il limite della chat. Riprova con un nuovo invito."
            else -> "Il server ha rifiutato la richiesta. Verifica l’indirizzo o crea un nuovo invito."
        }
        is IOException -> "Connessione interrotta. Controlla la rete e crea un nuovo invito."
        else -> "Risposta del server non valida. La chat è stata chiusa."
    }

    fun close() = end(null)

    fun shutdown() {
        close()
        lifecycle.complete()
    }

    private fun end(status: String?) {
        val session = room
        val startup = roomJob
        room = null
        startup?.cancel()
        linkJob?.cancel()
        linkJob = null
        sendJob?.cancel()
        expiryJob?.cancel()
        roomJob = null
        sendJob = null
        expiryJob = null
        session?.crypto?.close()
        publish(ChatState(ChatPhase.HOME, status = status))
        if (session != null) {
            val opened = session.opened
            scope.launch(Dispatchers.IO) {
                if (!opened) startup?.join()
                runCatching { session.relay.close() }
            }
        }
    }

    private fun publish(next: ChatState) {
        state = next
        onState(next)
    }

    private class Room(val relay: RelayClient, val crypto: SecureSession) {
        var opened = false
    }

    private companion object {
        const val EXPIRED = "L’invito è scaduto. Crea un nuovo QR."
        const val LINK_USED = "Il link è scaduto o è già stato usato. Chiedi un nuovo invito."
        const val RECONNECTING = "Connessione interrotta. Riconnessione…"
    }
}
