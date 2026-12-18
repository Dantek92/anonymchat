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

private val ONION_HOST = Regex("^[a-z2-7]{56}\\.onion$")

internal fun isOnionEndpoint(endpoint: String): Boolean =
    runCatching { ONION_HOST.matches(URI(endpoint).host.orEmpty()) }.getOrDefault(false)

/** Accepts an HTTPS root URL, or a plain HTTP root URL for a Tor onion service. */
internal fun httpsEndpoint(value: String): String {
    require(value.length <= 240)
    val uri = URI(value)
    val scheme = uri.scheme?.lowercase()
    val host = uri.host?.lowercase()
    require(host != null && uri.rawUserInfo == null)
    // Onion addresses authenticate and encrypt the link inside Tor, so they do not need TLS.
    require(scheme == "https" || (scheme == "http" && ONION_HOST.matches(host)))
    require(uri.port == -1 || uri.port in 1..65535)
    require(uri.rawPath.isEmpty() || uri.rawPath == "/")
    require(uri.rawQuery == null && uri.rawFragment == null)
    return "$scheme://${if (scheme == "https") uri.host else host}" + if (uri.port == -1) "" else ":${uri.port}"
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
        private const val PREFIX = "anonymchat-v2"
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

private val LINK = Regex("^(https?://[^/?#]+)/j/([A-Za-z0-9_-]{22})#([A-Za-z0-9_-]{43})$", RegexOption.IGNORE_CASE)

internal class InvitationLink(val endpoint: String, val code: String, val secret: ByteArray)

internal fun isInvitationLink(value: String): Boolean =
    Regex("^https?://[^/?#]+/j/[A-Za-z0-9_-]{22}#", RegexOption.IGNORE_CASE).containsMatchIn(value.trim())

/** The relay picks the code; the secret rides in the #fragment, which is never sent to the server. */
internal fun encodeLink(endpoint: String, code: String, secret: ByteArray): String {
    require(Regex("^[A-Za-z0-9_-]{22}$").matches(code) && secret.size == 32)
    return "${httpsEndpoint(endpoint)}/j/$code#${encodeBase64(secret)}"
}

internal fun parseLink(value: String): InvitationLink {
    require(value.length <= 400)
    val match = requireNotNull(LINK.matchEntire(value.trim()))
    val secret = decodeBase64(match.groupValues[3])
    require(secret.size == 32)
    return InvitationLink(httpsEndpoint(match.groupValues[1]), match.groupValues[2], secret)
}
