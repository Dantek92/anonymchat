package it.anonymchat

import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.URL
import javax.net.ssl.HttpsURLConnection

internal class RelayClient(endpoint: String, private val room: String, private val token: String) {
    private val roomsUrl = "$endpoint/v1/rooms"
    private val roomUrl = "$roomsUrl/$room"

    fun create(guestToken: String) {
        request("POST", roomsUrl, body = JSONObject()
            .put("room", room)
            .put("creatorToken", token)
            .put("guestToken", guestToken), useToken = false)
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
        val connection = URL(url).openConnection() as HttpsURLConnection
        try {
            connection.requestMethod = method
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.connectTimeout = 8_000
            connection.readTimeout = if (poll) 30_000 else 8_000
            connection.setRequestProperty("Accept", "application/json")
            if (useToken) connection.setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                val bytes = body.toString().toByteArray(Charsets.UTF_8)
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                connection.setFixedLengthStreamingMode(bytes.size)
                connection.outputStream.use { it.write(bytes) }
            }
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

internal class RelayPacket(val sequence: Long, val bytes: ByteArray)

internal class RelayHttpException(val status: Int) : IOException()
