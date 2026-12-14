package com.t3band.approver.t3

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/**
 * Real OkHttp WebSocket transport for the Effect RPC v2 client.
 */
class OkHttpRpcTransportFactory(
    private val client: OkHttpClient = defaultClient,
) : RpcTransportFactory {

    companion object {
        private val defaultClient: OkHttpClient by lazy {
            OkHttpClient.Builder().build()
        }
    }

    override fun open(
        url: String,
        headers: Map<String, String>,
        listener: RpcTransportListener,
    ): RpcTransport {
        val builder = Request.Builder().url(url)
        for ((name, value) in headers) {
            builder.header(name, value)
        }
        val socket = client.newWebSocket(
            builder.build(),
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    listener.onOpen()
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    listener.onText(text)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    listener.onClosed(code, reason)
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    listener.onFailure(t)
                }
            },
        )
        return object : RpcTransport {
            override fun send(text: String): Boolean = socket.send(text)
            override fun close() {
                socket.close(1000, "client disconnect")
            }
        }
    }
}
