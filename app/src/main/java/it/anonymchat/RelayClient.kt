package it.anonymchat

import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.URL
import javax.net.ssl.HttpsURLConnection

/** Orbot exposes Tor as a SOCKS5 proxy on this address. */
private const val ORBOT_SOCKS_PORT = 9050

internal class TorUnavailableException : IOException()

internal class RelayClient(
    endpoint: String,
    private val room: String,
    private val token: String,
    private val tor: Boolean = false
) {
    init {
        require(tor || !isOnionEndpoint(endpoint)) { "Onion relays require Tor" }
        require(tor || endpoint.startsWith("https://"))
    }

    // The hostname stays unresolved, so DNS lookups also travel inside Tor.
    private val proxy = if (tor) {
        Proxy(Proxy.Type.SOCKS, InetSocketAddress.createUnresolved("127.0.0.1", ORBOT_SOCKS_PORT))
    } else {
        Proxy.NO_PROXY
    }

    private val baseUrl = endpoint
    private val roomsUrl = "$endpoint/v1/rooms"
    private val roomUrl = "$roomsUrl/$room"

    fun create(guestToken: String) {
        request("POST", roomsUrl, body = JSONObject()
            .put("room", room)
            .put("creatorToken", token)
            .put("guestToken", guestToken), useToken = false)
    }

    /** Asks the relay for a one-shot link code. Old relays without links answer 404. */
    fun createLink(guestToken: String, issuedAt: Long): String {
        val response = JSONObject(request("POST", "$roomUrl/link", JSONObject()
            .put("guestToken", guestToken)
            .put("issuedAt", issuedAt)))
        val code = response.getString("link")
        require(response.length() == 1 && Regex("^[A-Za-z0-9_-]{22}$").matches(code))
        return code
    }

    fun resolveLink(code: String): ResolvedLink {
        require(Regex("^[A-Za-z0-9_-]{22}$").matches(code))
        val response = JSONObject(request("GET", "$baseUrl/v1/links/$code", useToken = false))
        require(response.length() == 3)
        val resolved = ResolvedLink(response.getString("room"), response.getString("guestToken"), response.getLong("issuedAt"))
        require(decodeBase64(resolved.room).size == 16 && decodeBase64(resolved.guestToken).size == 32)
        return resolved
    }

    fun join() {
        request("POST", "$roomUrl/join", JSONObject())
    }

    fun post(id: String, payload: String) {
        request("POST", "$roomUrl/messages", JSONObject().put("id", id).put("payload", payload))
    }

    fun poll(after: Long): List<RelayPacket> {
        val response = request("GET", "$roomUrl/messages?after=$after", poll = true)
        val messages = JSONObject(response).getJSONArray("messages")
        require(messages.length() <= 64)
        var lastSequence = after
        return List(messages.length()) { index ->
            val message = messages.getJSONObject(index)
            val seq = message.getLong("seq")
            val payload = message.getString("payload")
            require(seq > lastSequence && payload.length in 1..8192)
            lastSequence = seq
            RelayPacket(seq, decodeBase64(payload))
        }
    }

    fun close() {
        request("DELETE", roomUrl)
    }

    private fun request(
        method: String,
        url: String,
        body: JSONObject? = null,
        useToken: Boolean = true,
        poll: Boolean = false
    ): String {
        val connection = URL(url).openConnection(proxy) as HttpURLConnection
        // Plain HTTP is only possible for onion services, which Tor already encrypts end to end.
        require(connection is HttpsURLConnection || (tor && isOnionEndpoint(url)))
        try {
            connection.requestMethod = method
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.connectTimeout = if (tor) 60_000 else 8_000
            connection.readTimeout = if (tor) 60_000 else if (poll) 30_000 else 8_000
            connection.setRequestProperty("Accept", "application/json")
            if (useToken) connection.setRequestProperty("Authorization", "Bearer $token")
            val bytes = body?.toString()?.toByteArray(Charsets.UTF_8)
            if (bytes != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                connection.setFixedLengthStreamingMode(bytes.size)
            }
            try {
                connection.connect()
            } catch (error: ConnectException) {
                // With Tor enabled, a refused connection means Orbot is not running.
                if (tor) throw TorUnavailableException()
                throw error
            }
            if (bytes != null) connection.outputStream.use { it.write(bytes) }
            val status = connection.responseCode
            if (status !in 200..299) throw RelayHttpException(status)
            return connection.inputStream.use { input ->
                val output = ByteArrayOutputStream()
                val buffer = ByteArray(8192)
                val limit = if (poll) 600 * 1024 else 4096
                while (true) {
                    val size = input.read(buffer)
                    if (size == -1) break
                    require(output.size() + size <= limit)
                    output.write(buffer, 0, size)
                }
                output.toString(Charsets.UTF_8.name())
            }
        } finally {
            connection.disconnect()
        }
    }
}

internal class ResolvedLink(val room: String, val guestToken: String, val issuedAt: Long)

/** Turns a link code back into the room and guest token, without any room credentials. */
internal fun resolveLink(endpoint: String, code: String, tor: Boolean): ResolvedLink =
    RelayClient(endpoint, encodeBase64(randomBytes(16)), encodeBase64(randomBytes(32)), tor).resolveLink(code)

internal class RelayPacket(val sequence: Long, val bytes: ByteArray)

internal class RelayHttpException(val status: Int) : IOException()
