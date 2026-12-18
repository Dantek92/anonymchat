package it.anonymchat.crypto

import java.nio.ByteBuffer
import java.security.GeneralSecurityException
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.PublicKey
import java.security.spec.X509EncodedKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

internal const val PUBLIC_KEY_BYTES = 32
internal const val TAG_BYTES = 16
internal val EMPTY = ByteArray(0)

private val PROTOCOL = "Noise_NNpsk0_25519_AESGCM_SHA256".toByteArray(Charsets.US_ASCII)
// DER SubjectPublicKeyInfo with the X25519 OID (RFC 8410) and a 32-byte BIT STRING.
private val X25519_SPKI = byteArrayOf(0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00)

/** Noise rev. 34, sections 5, 9 and 12, specialized to NNpsk0. */
internal class NoiseHandshake(prologue: ByteArray, psk: ByteArray) : AutoCloseable {
    private var transcriptHash = PROTOCOL.copyOf(32)
    private var chainingKey = transcriptHash.copyOf()
    private var cipher: NoiseCipher? = null

    init {
        mixHash(prologue)
        val (nextChain, hashMaterial, key) = hkdf(chainingKey, psk, 3)
        replaceKeys(nextChain, key)
        mixHash(hashMaterial)
        hashMaterial.fill(0)
    }

    fun writeEphemeral(key: PublicKey): ByteArray {
        val encoded = key.encoded
        requireSecure(
            encoded.size == X25519_SPKI.size + PUBLIC_KEY_BYTES &&
                encoded.copyOf(X25519_SPKI.size).contentEquals(X25519_SPKI),
            "Invalid X25519 public key",
        )
        return encoded.copyOfRange(X25519_SPKI.size, encoded.size).also(::mixEphemeral)
    }

    fun mixEphemeral(rawPublicKey: ByteArray) {
        mixHash(rawPublicKey)
        // In PSK patterns each ephemeral public key also randomizes the encryption key.
        mixKey(rawPublicKey)
    }

    fun mixDh(privateKey: PrivateKey, rawPublicKey: ByteArray) {
        val peer = KeyFactory.getInstance("XDH")
            .generatePublic(X509EncodedKeySpec(X25519_SPKI + rawPublicKey))
        val secret = KeyAgreement.getInstance("XDH").run {
            init(privateKey)
            doPhase(peer, true)
            generateSecret()
        }
        try {
            requireSecure(!MessageDigest.isEqual(secret, ByteArray(PUBLIC_KEY_BYTES)), "Invalid shared secret")
            mixKey(secret)
        } finally {
            secret.fill(0)
        }
    }

    fun writePayload(plaintext: ByteArray): ByteArray =
        checkNotNull(cipher).encrypt(plaintext, transcriptHash).also(::mixHash)

    fun readPayload(ciphertext: ByteArray): ByteArray =
        checkNotNull(cipher).decrypt(ciphertext, transcriptHash).also { mixHash(ciphertext) }

    fun split(): Pair<NoiseCipher, NoiseCipher> {
        val (initiatorKey, responderKey) = hkdf(chainingKey, EMPTY, 2)
        return NoiseCipher(initiatorKey) to NoiseCipher(responderKey)
    }

    override fun close() {
        cipher?.close()
        cipher = null
        chainingKey.fill(0)
        transcriptHash.fill(0)
    }

    private fun mixKey(input: ByteArray) {
        val (nextChain, key) = hkdf(chainingKey, input, 2)
        replaceKeys(nextChain, key)
    }

    private fun mixHash(input: ByteArray) {
        transcriptHash = MessageDigest.getInstance("SHA-256").run {
            update(transcriptHash)
            digest(input)
        }
    }

    private fun replaceKeys(nextChain: ByteArray, key: ByteArray) {
        chainingKey.fill(0)
        chainingKey = nextChain
        cipher?.close()
        cipher = NoiseCipher(key)
    }
}

internal class NoiseCipher(private val key: ByteArray) : AutoCloseable {
    private var counter = 0L

    fun encrypt(plaintext: ByteArray, aad: ByteArray = EMPTY): ByteArray =
        crypt(Cipher.ENCRYPT_MODE, plaintext, aad)

    fun decrypt(ciphertext: ByteArray, aad: ByteArray = EMPTY): ByteArray =
        crypt(Cipher.DECRYPT_MODE, ciphertext, aad)

    override fun close() {
        key.fill(0)
        counter = MAX_RECORDS
    }

    private fun crypt(mode: Int, input: ByteArray, aad: ByteArray): ByteArray {
        requireSecure(counter < MAX_RECORDS, "Session record limit reached")
        // Noise AESGCM nonces use four zero bytes followed by the big-endian counter.
        val nonce = ByteBuffer.allocate(12).putInt(0).putLong(counter).array()
        val result = Cipher.getInstance("AES/GCM/NoPadding").run {
            init(mode, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BYTES * 8, nonce))
            if (aad.isNotEmpty()) updateAAD(aad)
            doFinal(input)
        }
        counter++
        return result
    }

    private companion object {
        const val MAX_RECORDS = 1L shl 24
    }
}

private fun hkdf(chainingKey: ByteArray, input: ByteArray, outputs: Int): Array<ByteArray> {
    val hmac = Mac.getInstance("HmacSHA256")
    hmac.init(SecretKeySpec(chainingKey, "HmacSHA256"))
    val secret = hmac.doFinal(input)
    try {
        hmac.init(SecretKeySpec(secret, "HmacSHA256"))
        var previous = EMPTY
        return Array(outputs) { index ->
            hmac.update(previous)
            hmac.update((index + 1).toByte())
            hmac.doFinal().also { previous = it }
        }
    } finally {
        secret.fill(0)
    }
}

internal fun requireSecure(condition: Boolean, message: String) {
    if (!condition) throw GeneralSecurityException(message)
}
