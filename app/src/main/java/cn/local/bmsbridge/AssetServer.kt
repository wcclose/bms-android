package cn.local.bmsbridge

import android.content.res.AssetManager
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import kotlin.concurrent.thread

/**
 * 本地 HTTP 服务：把 assets/web 暴露在 127.0.0.1 上。
 * 用固定端口是为了让 localStorage 的 origin 稳定（历史记录不会丢），
 * 同时满足高德 JS API 的 127.0.0.1 白名单。
 */
class AssetServer(private val assets: AssetManager, private val preferredPort: Int = 8765) {

    var port: Int = preferredPort
        private set

    private var server: ServerSocket? = null
    private var running = false

    fun start(): Int {
        for (candidate in intArrayOf(preferredPort, preferredPort + 1, preferredPort + 2)) {
            try {
                val socket = ServerSocket(candidate, 8, InetAddress.getByName("127.0.0.1"))
                server = socket
                port = candidate
                running = true
                thread(name = "bms-assets", isDaemon = true) { acceptLoop(socket) }
                return candidate
            } catch (e: Exception) {
                // 端口被占用就换下一个
            }
        }
        throw IllegalStateException("无法绑定本地端口")
    }

    fun stop() {
        running = false
        try { server?.close() } catch (e: Exception) { }
        server = null
    }

    private fun acceptLoop(socket: ServerSocket) {
        while (running) {
            val client = try {
                socket.accept()
            } catch (e: Exception) {
                break
            }
            thread(isDaemon = true) { handle(client) }
        }
    }

    private fun handle(client: Socket) {
        try {
            client.soTimeout = 4000
            val reader = client.getInputStream().bufferedReader()
            val requestLine = reader.readLine() ?: return
            var line = reader.readLine()
            while (!line.isNullOrEmpty()) { line = reader.readLine() }

            var path = requestLine.split(" ").getOrNull(1) ?: "/index.html"
            val query = path.indexOf('?')
            if (query >= 0) path = path.substring(0, query)
            if (path == "/" || path.isEmpty()) path = "/index.html"
            val name = path.removePrefix("/")

            val body: ByteArray = try {
                assets.open("web/$name").use { it.readBytes() }
            } catch (e: Exception) {
                ByteArray(0)
            }

            val out = client.getOutputStream()
            if (body.isEmpty()) {
                out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
            } else {
                val head = buildString {
                    append("HTTP/1.1 200 OK\r\n")
                    append("Content-Type: ").append(mimeOf(name)).append("\r\n")
                    append("Content-Length: ").append(body.size).append("\r\n")
                    append("Cache-Control: no-store, no-cache, must-revalidate\r\n")
                    append("Pragma: no-cache\r\n")
                    append("Access-Control-Allow-Origin: *\r\n")
                    append("Connection: close\r\n\r\n")
                }
                out.write(head.toByteArray())
                out.write(body)
            }
            out.flush()
        } catch (e: Exception) {
            // 客户端提前断开是常态，忽略
        } finally {
            try { client.close() } catch (e: Exception) { }
        }
    }

    private fun mimeOf(name: String): String = when {
        name.endsWith(".html") -> "text/html; charset=utf-8"
        name.endsWith(".js") -> "application/javascript; charset=utf-8"
        name.endsWith(".css") -> "text/css; charset=utf-8"
        name.endsWith(".json") -> "application/json; charset=utf-8"
        name.endsWith(".png") -> "image/png"
        name.endsWith(".jpg") || name.endsWith(".jpeg") -> "image/jpeg"
        name.endsWith(".svg") -> "image/svg+xml"
        name.endsWith(".ico") -> "image/x-icon"
        else -> "application/octet-stream"
    }
}
