package it.anonymchat.crypto

import java.security.GeneralSecurityException
import java.security.KeyFactory
import java.security.KeyPair
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class SecureSessionTest {
    @Test
    fun mutualConfirmationAndBidirectionalMessages() = withPeers { creator, guest ->
        val hello = guest.startHandshake()
        val response = requireNotNull(creator.receiveHandshake(hello))
        assertFalse(creator.isReady)
        assertFalse(guest.isReady)
        assertThrows(GeneralSecurityException::class.java) { creator.encrypt("Ancora no") }

        val confirmation = requireNotNull(guest.receiveHandshake(response))
        assertTrue(guest.isReady)
        assertFalse(creator.isReady)
        assertNull(creator.receiveHandshake(confirmation))
        assertTrue(creator.isReady)

        val message = "È una chat privata 🔒"
        val encrypted = guest.encrypt(message)
        assertFalse(encrypted.contentEquals(message.toByteArray()))
        assertEquals(message, creator.decrypt(encrypted))
        assertEquals("Ciao!", guest.decrypt(creator.encrypt("Ciao!")))
        assertEquals(message, creator.decrypt(guest.encrypt(message)))
    }

    @Test
    fun rejectsWrongInvitationOrRoom() {
        withPeers(guestPsk = ByteArray(32) { 99 }) { creator, guest ->
            assertThrows(GeneralSecurityException::class.java) { creator.receiveHandshake(guest.startHandshake()) }
        }
        withPeers(guestRoom = ByteArray(16) { 99 }) { creator, guest ->
            assertThrows(GeneralSecurityException::class.java) { creator.receiveHandshake(guest.startHandshake()) }
        }
    }

    @Test
    fun rejectsTamperedResponseAndConfirmation() {
        withPeers { creator, guest ->
            val response = requireNotNull(creator.receiveHandshake(guest.startHandshake()))
            assertThrows(GeneralSecurityException::class.java) { guest.receiveHandshake(tamper(response)) }
            assertFalse(guest.isReady)
        }
        withPeers { creator, guest ->
            val response = requireNotNull(creator.receiveHandshake(guest.startHandshake()))
            val confirmation = requireNotNull(guest.receiveHandshake(response))
            assertThrows(GeneralSecurityException::class.java) { creator.receiveHandshake(tamper(confirmation)) }
            assertFalse(creator.isReady)
        }
    }

    @Test
    fun rejectsTamperedReplayedReflectedAndOutOfOrderRecords() {
        withConnectedPeers { creator, guest ->
            assertThrows(GeneralSecurityException::class.java) { creator.decrypt(tamper(guest.encrypt("Ciao"))) }
            assertFalse(creator.isReady)
        }
        withConnectedPeers { creator, guest ->
            val packet = guest.encrypt("Ciao")
            assertEquals("Ciao", creator.decrypt(packet))
            assertThrows(GeneralSecurityException::class.java) { creator.decrypt(packet) }
        }
        withConnectedPeers { _, guest ->
            val packet = guest.encrypt("Ciao")
            assertThrows(GeneralSecurityException::class.java) { guest.decrypt(packet) }
        }
        withConnectedPeers { creator, guest ->
            guest.encrypt("Primo")
            val second = guest.encrypt("Secondo")
            assertThrows(GeneralSecurityException::class.java) { creator.decrypt(second) }
        }
    }

    @Test
    fun enforcesUtf8ByteLimitAndReleasesSessionOnClose() = withConnectedPeers { creator, guest ->
        val message = "é".repeat(SecureSession.MAX_MESSAGE_BYTES / 2)
        assertThrows(GeneralSecurityException::class.java) { guest.encrypt(message + "a") }
        assertEquals(message, creator.decrypt(guest.encrypt(message)))
        guest.close()
        assertFalse(guest.isReady)
        assertThrows(GeneralSecurityException::class.java) { guest.encrypt("Ciao") }
    }

    @Test
    fun matchesCacophonyNoiseVector() {
        // https://github.com/haskell-cryptography/cacophony/blob/master/vectors/cacophony.txt
        val prologue = hex("4a6f686e2047616c74")
        val psk = hex("54686973206973206d7920417573747269616e20706572737065637469766521")
        val initiatorKey = vectorKeyPair(
            "893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a",
            "ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c7944",
        )
        val responderKey = vectorKeyPair(
            "bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b",
            "95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f144808843",
        )
        val firstPayload = hex("4c756477696720766f6e204d69736573")
        val secondPayload = hex("4d757272617920526f746862617264")
        NoiseHandshake(prologue, psk).use { initiator ->
            NoiseHandshake(prologue, psk).use { responder ->
                val initiatorPublic = initiator.writeEphemeral(initiatorKey.public)
                val firstCiphertext = initiator.writePayload(firstPayload)
                assertArrayEquals(hex("7c37a89fc17813788d30df2d59501d6066f5f8aecc3406bbd9829f2d24a531b1"), firstCiphertext)
                responder.mixEphemeral(initiatorPublic)
                assertArrayEquals(firstPayload, responder.readPayload(firstCiphertext))

                val responderPublic = responder.writeEphemeral(responderKey.public)
                responder.mixDh(responderKey.private, initiatorPublic)
                val secondCiphertext = responder.writePayload(secondPayload)
                assertArrayEquals(hex("2f29d79368ef9de4e1ae7a362fb05bf0ad668e026bf5714554497b3a720461"), secondCiphertext)
                initiator.mixEphemeral(responderPublic)
                initiator.mixDh(initiatorKey.private, responderPublic)
                assertArrayEquals(secondPayload, initiator.readPayload(secondCiphertext))

                val (initiatorWrite, initiatorRead) = initiator.split()
                val (responderRead, responderWrite) = responder.split()
                val thirdPayload = hex("462e20412e20486179656b")
                val fourthPayload = hex("4361726c204d656e676572")
                val fifthPayload = hex("4a65616e2d426170746973746520536179")
                val thirdCiphertext = initiatorWrite.encrypt(thirdPayload)
                val fourthCiphertext = responderWrite.encrypt(fourthPayload)
                val fifthCiphertext = initiatorWrite.encrypt(fifthPayload)
                assertArrayEquals(hex("7c01e898a6201f36aecee532e29cd0b7f8ffa29d3366ad0dce39a6"), thirdCiphertext)
                assertArrayEquals(hex("a9ff535aace3db6a1da1a7fb00fe2de2622bb373abad9fb42c00e0"), fourthCiphertext)
                assertArrayEquals(hex("6cfc49a3e65472edc2d0152abe5ce950170a8a47c959f30bd48b5f0aacf29adbfd"), fifthCiphertext)
                assertArrayEquals(thirdPayload, responderRead.decrypt(thirdCiphertext))
                assertArrayEquals(fourthPayload, initiatorRead.decrypt(fourthCiphertext))
                assertArrayEquals(fifthPayload, responderRead.decrypt(fifthCiphertext))
                listOf(initiatorWrite, initiatorRead, responderRead, responderWrite).forEach { it.close() }
            }
        }
    }

    private fun withPeers(
        guestRoom: ByteArray = room,
        guestPsk: ByteArray = psk,
        operation: (SecureSession, SecureSession) -> Unit,
    ) {
        SecureSession(SecureSession.Role.CREATOR, room, psk).use { creator ->
            SecureSession(SecureSession.Role.GUEST, guestRoom, guestPsk).use { guest ->
                operation(creator, guest)
            }
        }
    }

    @Test
    fun padsEveryMessageToOneFixedSize() = withConnectedPeers { creator, guest ->
        val messages = listOf("a", "ciao, come stai?", "x".repeat(SecureSession.MAX_MESSAGE_BYTES))
        for (message in messages) {
            val packet = guest.encrypt(message)
            assertEquals(SecureSession.PACKET_BYTES, packet.size)
            assertEquals(message, creator.decrypt(packet))
        }
        assertEquals(2 + 4096 + 16, SecureSession.PACKET_BYTES)
        val packet = guest.encrypt("ciao")
        assertThrows(GeneralSecurityException::class.java) { creator.decrypt(packet.copyOf(packet.size - 1)) }
    }

    private fun withConnectedPeers(operation: (SecureSession, SecureSession) -> Unit) = withPeers { creator, guest ->
        val response = requireNotNull(creator.receiveHandshake(guest.startHandshake()))
        creator.receiveHandshake(requireNotNull(guest.receiveHandshake(response)))
        operation(creator, guest)
    }

    private fun tamper(input: ByteArray): ByteArray = input.copyOf().also { changed ->
        changed[changed.lastIndex] = (changed.last().toInt() xor 1).toByte()
    }

    private fun vectorKeyPair(privateKey: String, publicKey: String): KeyPair = KeyFactory.getInstance("XDH").run {
        KeyPair(
            generatePublic(X509EncodedKeySpec(hex("302a300506032b656e032100$publicKey"))),
            generatePrivate(PKCS8EncodedKeySpec(hex("302e020100300506032b656e04220420$privateKey"))),
        )
    }

    private fun hex(input: String): ByteArray = input.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

    private companion object {
        val room = ByteArray(16) { it.toByte() }
        val psk = ByteArray(32) { (it + 17).toByte() }
    }
}
