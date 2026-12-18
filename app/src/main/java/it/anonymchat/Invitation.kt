package it.anonymchat

import java.net.URI
import java.security.SecureRandom
import java.util.Base64

private val random = SecureRandom()
private val encoder = Base64.getUrlEncoder().withoutPadding()
private val decoder = Base64.getUrlDecoder()

internal fun randomBytes(size: Int): ByteArray = ByteArray(size).also(random::nextBytes)

internal fun encodeBase64(bytes: ByteArray): String = encoder.encodeToString(bytes)

internal fun decodeBase64(value: String): ByteArray {
    val bytes = decoder.decode(value)
    require(encodeBase64(bytes) == value)
    return bytes
}

internal fun httpsEndpoint(value: String): String {
    require(value.length <= 240)
    val uri = URI(value)
    require(uri.scheme.equals("https", ignoreCase = true))
    require(uri.host != null && uri.rawUserInfo == null)
    require(uri.port == -1 || uri.port in 1..65535)
    require(uri.rawPath.isEmpty() || uri.rawPath == "/")
    require(uri.rawQuery == null && uri.rawFragment == null)
    return "https://${uri.host}" + if (uri.port == -1) "" else ":${uri.port}"
}

internal class Invitation(
    val endpoint: String,
    val room: String,
    val guestToken: String,
    val secret: ByteArray,
    val issuedAt: Long
) {
    fun encode(): String = listOf(
        PREFIX,
        encodeBase64(endpoint.toByteArray(Charsets.UTF_8)),
        room,
        guestToken,
        issuedAt.toString(),
        encodeBase64(secret)
    ).joinToString(":")

    fun remainingMillis(now: Long): Long = (LIFETIME_MILLIS - (now - issuedAt))
        .coerceIn(0, LIFETIME_MILLIS)

    companion object {
        const val LIFETIME_MILLIS = 300_000L
        private const val PREFIX = "anonymchat-v1"
        private const val CLOCK_SKEW_MILLIS = 30_000L

        fun parse(value: String, now: Long): Invitation {
            require(value.length <= 560)
            val parts = value.split(':', limit = 7)
            require(parts.size == 6 && parts[0] == PREFIX)
            val endpoint = httpsEndpoint(decodeBase64(parts[1]).toString(Charsets.UTF_8))
            require(decodeBase64(parts[2]).size == 16 && decodeBase64(parts[3]).size == 32)
            val issuedAt = parts[4].toLongOrNull() ?: throw IllegalArgumentException()
            if (issuedAt <= now - LIFETIME_MILLIS || issuedAt > now + CLOCK_SKEW_MILLIS) {
                throw InvitationExpiredException()
            }
            val secret = decodeBase64(parts[5])
            if (secret.size != 32) {
                secret.fill(0)
                throw IllegalArgumentException()
            }
            return Invitation(endpoint, parts[2], parts[3], secret, issuedAt)
        }
    }
}

internal class InvitationExpiredException : IllegalArgumentException()
