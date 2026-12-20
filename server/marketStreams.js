import { createHash } from "node:crypto";

function sendToClient(client, value, WebSocket) {
  if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(value));
}

export function createMarketStreamManager({
  WebSocket,
  subscribeRequest,
  decodeMessage,
  logger = console,
  idleTimeoutMs = 30_000,
}) {
  const streams = new Map();

  function isCurrent(stream) {
    return streams.get(stream.uid) === stream && !stream.closing;
  }

  function status(stream, value, detail) {
    for (const client of stream.clients) {
      sendToClient(client.socket, { type: "status", status: value, detail }, WebSocket);
    }
  }

  function stopStream(stream, closeClients = false) {
    if (stream.closing) return;
    stream.closing = true;
    clearTimeout(stream.retryTimer);
    clearTimeout(stream.idleTimer);
    if (streams.get(stream.uid) === stream) streams.delete(stream.uid);
    if (closeClients) {
      for (const client of stream.clients) {
        client.stream = null;
        client.socket.close(1012, "Upstox credentials changed");
      }
    }
    stream.clients.clear();
    stream.keys.clear();
    const socket = stream.socket;
    stream.socket = null;
    if (socket && socket.readyState < WebSocket.CLOSING) {
      socket.close(1000, "No active subscribers");
    }
  }

  function connect(stream) {
    if (!isCurrent(stream) || stream.socket || stream.keys.size === 0 || stream.clients.size === 0) return;
    status(stream, "connecting", "Opening this user's Upstox market-data stream.");
    const socket = new WebSocket("wss://api.upstox.com/v3/feed/market-data-feed", {
      headers: { Authorization: `Bearer ${stream.token}`, Accept: "*/*" },
      followRedirects: true,
      handshakeTimeout: 15_000,
      maxPayload: 16 * 1024 * 1024,
    });
    stream.socket = socket;
    socket.on("open", () => {
      if (!isCurrent(stream) || stream.socket !== socket) return;
      stream.retryCount = 0;
      if (stream.keys.size > 0) socket.send(subscribeRequest([...stream.keys]));
      status(stream, "connected", "Receiving this user's Upstox market ticks.");
    });
    socket.on("message", (data) => {
      if (!isCurrent(stream)) return;
      try {
        const message = decodeMessage(data);
        for (const client of stream.clients) {
          const clientFeeds = Object.fromEntries(Object.entries(message.feeds ?? {})
            .filter(([instrumentKey]) => client.keys.has(instrumentKey)));
          if (Object.keys(clientFeeds).length > 0) {
            sendToClient(client.socket, {
              type: "feed",
              currentTs: message.currentTs,
              feeds: clientFeeds,
            }, WebSocket);
          }
        }
      } catch (error) {
        logger.error("Could not decode an Upstox market-data message:", error.message);
        status(stream, "error", "Could not decode an Upstox market-data message.");
      }
    });
    socket.on("error", (error) => {
      logger.error("Upstox market stream error:", error.message);
      status(stream, "error", "Upstox market stream connection failed.");
    });
    socket.on("close", (code) => {
      if (stream.socket === socket) stream.socket = null;
      if (!isCurrent(stream)) return;
      status(stream, "disconnected", `Upstox market stream closed (${code}).`);
      if (stream.clients.size > 0 && stream.keys.size > 0 && stream.retryCount < 8) {
        const delay = Math.min(30_000, 1000 * (2 ** stream.retryCount));
        stream.retryCount += 1;
        stream.retryTimer = setTimeout(() => connect(stream), delay);
      }
    });
  }

  function reconcile(stream) {
    const nextKeys = new Set([...stream.clients].flatMap((client) => [...client.keys]));
    const added = [...nextKeys].filter((key) => !stream.keys.has(key));
    const removed = [...stream.keys].filter((key) => !nextKeys.has(key));
    stream.keys = nextKeys;
    if (stream.socket?.readyState === WebSocket.OPEN) {
      if (removed.length > 0) stream.socket.send(subscribeRequest(removed, "unsub"));
      if (added.length > 0) stream.socket.send(subscribeRequest(added));
    } else {
      connect(stream);
    }
  }

  function attach(client, token) {
    const tokenHash = createHash("sha256").update(token).digest("hex");
    let stream = streams.get(client.uid);
    if (stream && stream.tokenHash !== tokenHash) {
      stopStream(stream, true);
      stream = null;
    }
    if (!stream) {
      stream = {
        uid: client.uid,
        token,
        tokenHash,
        socket: null,
        keys: new Set(),
        clients: new Set(),
        retryTimer: null,
        retryCount: 0,
        idleTimer: null,
        closing: false,
      };
      streams.set(client.uid, stream);
    }
    clearTimeout(stream.idleTimer);
    stream.idleTimer = null;
    client.stream = stream;
    stream.clients.add(client);
    return stream;
  }

  function setSubscriptions(client, keys) {
    const stream = client.stream;
    if (!stream || !isCurrent(stream)) throw new Error("Upstox market stream is no longer available.");
    client.keys = new Set(keys);
    reconcile(stream);
  }

  function detach(client) {
    const stream = client.stream;
    if (!stream) return;
    client.stream = null;
    stream.clients.delete(client);
    reconcile(stream);
    if (stream.clients.size === 0) {
      stream.idleTimer = setTimeout(() => stopStream(stream), idleTimeoutMs);
    }
  }

  function getStatus(client) {
    return client.stream?.socket?.readyState === WebSocket.OPEN ? "connected" : "connecting";
  }

  function stop(uid) {
    const stream = streams.get(uid);
    if (stream) stopStream(stream, true);
  }

  function stopAll() {
    for (const stream of streams.values()) stopStream(stream, true);
  }

  return { attach, setSubscriptions, detach, getStatus, stop, stopAll };
}
