package it.anonymchat.crypto

import java.nio.ByteBuffer
import java.nio.CharBuffer
import java.nio.charset.CharacterCodingException
import java.security.GeneralSecurityException
import java.security.KeyPair
import java.security.KeyPairGenerator

/** A room-scoped Noise session. Packets must be delivered once, in order, in each direction. */
class SecureSession(private val role: Role, roomId: ByteArray, psk: ByteArray) : AutoCloseable {
    enum class Role { CREATOR, GUEST }

    private enum class Stage { GUEST_START, HELLO, RESPONSE, CONFIRMATION, READY, CLOSED }

    private var stage = if (role == Role.GUEST) Stage.GUEST_START else Stage.HELLO
    private var handshake: NoiseHandshake? = run {
        require(roomId.size == 16 && psk.size == 32)
        NoiseHandshake("AnonymChat/room/v2".toByteArray(Charsets.US_ASCII) + roomId, psk)
    }
    private var guestEphemeral: KeyPair? = null
    private var sender: NoiseCipher? = null
    private var receiver: NoiseCipher? = null

    @get:Synchronized
    val isReady: Boolean
        get() = stage == Stage.READY

    @Synchronized
    fun startHandshake(): ByteArray {
        requireSecure(stage == Stage.GUEST_START, "Unexpected handshake start")
        return authenticate {
            val ephemeral = newEphemeral()
            guestEphemeral = ephemeral
            val noise = checkNotNull(handshake)
            val hello = noise.writeEphemeral(ephemeral.public) + noise.writePayload(EMPTY)
            stage = Stage.RESPONSE
            hello
        }
    }

    @Synchronized
    fun receiveHandshake(packet: ByteArray): ByteArray? = authenticate {
        when (stage) {
            Stage.HELLO -> {
                val noise = checkNotNull(handshake)
                val (peer, tag) = splitHandshakePacket(packet)
                noise.mixEphemeral(peer)
                noise.readPayload(tag)
                val ephemeral = newEphemeral()
                val publicKey = noise.writeEphemeral(ephemeral.public)
                noise.mixDh(ephemeral.private, peer)
                val response = publicKey + noise.writePayload(EMPTY)
                establishTransport(noise)
                stage = Stage.CONFIRMATION
                response
            }
            Stage.RESPONSE -> {
                val noise = checkNotNull(handshake)
                val (peer, tag) = splitHandshakePacket(packet)
                noise.mixEphemeral(peer)
                noise.mixDh(checkNotNull(guestEphemeral).private, peer)
                noise.readPayload(tag)
                establishTransport(noise)
                // The first transport record confirms the guest received the creator's fresh key.
                val confirmation = checkNotNull(sender).encrypt(EMPTY)
                stage = Stage.READY
                confirmation
            }
            Stage.CONFIRMATION -> {
                requireSecure(packet.size == TAG_BYTES, "Invalid key confirmation")
                checkNotNull(receiver).decrypt(packet)
                stage = Stage.READY
                null
            }
            else -> throw GeneralSecurityException("Unexpected handshake packet")
        }
    }

    @Synchronized
    fun encrypt(message: String): ByteArray {
        requireSecure(isReady, "Session is unavailable")
        requireSecure(message.length in 1..MAX_MESSAGE_BYTES, "Message size is out of bounds")
        val bytes = utf8 { Charsets.UTF_8.newEncoder().encode(CharBuffer.wrap(message)) }
        val plaintext = ByteArray(bytes.remaining()).also { bytes.get(it) }
        if (bytes.hasArray()) bytes.array().fill(0)
        try {
            requireSecure(plaintext.size <= MAX_MESSAGE_BYTES, "Message size is out of bounds")
            // Every message is padded to one fixed size, so the relay cannot infer its length.
            val frame = ByteArray(FRAME_BYTES)
            try {
                frame[0] = (plaintext.size ushr 8).toByte()
                frame[1] = plaintext.size.toByte()
                plaintext.copyInto(frame, LENGTH_BYTES)
                return authenticate { checkNotNull(sender).encrypt(frame) }
            } finally {
                frame.fill(0)
            }
        } finally {
            plaintext.fill(0)
        }
    }

    @Synchronized
    fun decrypt(packet: ByteArray): String {
        requireSecure(isReady, "Session is unavailable")
        return authenticate {
            requireSecure(packet.size == PACKET_BYTES, "Invalid message size")
            val frame = checkNotNull(receiver).decrypt(packet)
            try {
                val length = ((frame[0].toInt() and 0xff) shl 8) or (frame[1].toInt() and 0xff)
                requireSecure(length in 1..MAX_MESSAGE_BYTES, "Invalid message length")
                val end = LENGTH_BYTES + length
                for (index in end until frame.size) requireSecure(frame[index] == 0.toByte(), "Invalid padding")
                utf8 {
                    Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(frame, LENGTH_BYTES, length)).toString()
                }
            } finally {
                frame.fill(0)
            }
        }
    }

    @Synchronized
    override fun close() {
        handshake?.close()
        handshake = null
        guestEphemeral = null
        sender?.close()
        receiver?.close()
        sender = null
        receiver = null
        stage = Stage.CLOSED
    }

    private fun establishTransport(noise: NoiseHandshake) {
        val (guestToCreator, creatorToGuest) = noise.split()
        sender = if (role == Role.GUEST) guestToCreator else creatorToGuest
        receiver = if (role == Role.GUEST) creatorToGuest else guestToCreator
        noise.close()
        handshake = null
        guestEphemeral = null
    }

    private fun splitHandshakePacket(packet: ByteArray): Pair<ByteArray, ByteArray> {
        requireSecure(packet.size == PUBLIC_KEY_BYTES + TAG_BYTES, "Invalid handshake packet size")
        return packet.copyOfRange(0, PUBLIC_KEY_BYTES) to packet.copyOfRange(PUBLIC_KEY_BYTES, packet.size)
    }

    private inline fun <T> authenticate(operation: () -> T): T = try {
        operation()
    } catch (failure: GeneralSecurityException) {
        close()
        throw failure
    }

    private inline fun <T> utf8(operation: () -> T): T = try {
        operation()
    } catch (failure: CharacterCodingException) {
        throw GeneralSecurityException("Invalid message encoding", failure)
    }

    companion object {
        const val MAX_MESSAGE_BYTES = 4096
        private const val LENGTH_BYTES = 2
        const val FRAME_BYTES = LENGTH_BYTES + MAX_MESSAGE_BYTES
        const val PACKET_BYTES = FRAME_BYTES + TAG_BYTES

        private fun newEphemeral(): KeyPair = KeyPairGenerator.getInstance("XDH").run {
            // Android's Conscrypt selects X25519 by size and does not accept NamedParameterSpec.
            initialize(255)
            generateKeyPair()
        }
    }
}
