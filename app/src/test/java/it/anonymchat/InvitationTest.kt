package it.anonymchat

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class InvitationTest {
    private val onion = "http://${"a".repeat(56)}.onion"

    @Test
    fun acceptsHttpsAndOnionEndpointsOnly() {
        assertEquals("https://relay.example", httpsEndpoint("https://relay.example/"))
        assertEquals(onion, httpsEndpoint("$onion/"))
        assertTrue(isOnionEndpoint(onion))
        assertFalse(isOnionEndpoint("https://relay.example"))
        for (value in listOf("http://relay.example", "http://short.onion", "ftp://relay.example")) {
            assertThrows(IllegalArgumentException::class.java) { httpsEndpoint(value) }
        }
    }

    @Test
    fun roundTripsVersionTwoInvitationsWithTheWindowsFormat() {
        val now = 1_700_000_000_000L
        val secret = ByteArray(32) { it.toByte() }
        val invitation = Invitation(onion, encodeBase64(ByteArray(16)), encodeBase64(ByteArray(32) { 1 }), secret.copyOf(), now)
        val encoded = invitation.encode()
        assertTrue(encoded.startsWith("anonymchat-v2:"))
        val parsed = Invitation.parse(encoded, now)
        assertEquals(onion, parsed.endpoint)
        assertEquals(invitation.room, parsed.room)
        assertThrows(IllegalArgumentException::class.java) {
            Invitation.parse(encoded.replace("anonymchat-v2", "anonymchat-v1"), now)
        }
    }

    @Test
    fun relayClientRequiresTorForOnion() {
        val room = encodeBase64(ByteArray(16))
        val token = encodeBase64(ByteArray(32))
        assertThrows(IllegalArgumentException::class.java) { RelayClient(onion, room, token) }
        RelayClient(onion, room, token, tor = true)
    }

    @Test
    fun linksKeepTheSecretInTheFragment() {
        val secret = ByteArray(32) { 7 }
        val code = "A".repeat(22)
        val link = encodeLink("https://relay.example", code, secret)
        assertEquals("https://relay.example/j/$code#${encodeBase64(secret)}", link)
        assertTrue(isInvitationLink(link))
        val parsed = parseLink(link)
        assertEquals("https://relay.example", parsed.endpoint)
        assertEquals(code, parsed.code)
        assertTrue(parsed.secret.contentEquals(secret))
        assertFalse(isInvitationLink("anonymchat-v2:abc"))
        assertThrows(IllegalArgumentException::class.java) { parseLink("https://relay.example/j/$code") }
        assertThrows(IllegalArgumentException::class.java) { parseLink("http://relay.example/j/$code#${encodeBase64(secret)}") }
    }
}
