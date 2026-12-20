import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createMarketStreamManager } from "./marketStreams.js";

class FakeUpstreamSocket extends EventEmitter {
  static OPEN = 1;
  static CLOSING = 2;

  static instances = [];

  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.readyState = 0;
    this.sent = [];
    FakeUpstreamSocket.instances.push(this);
  }

  send(value) {
    this.sent.push(value);
  }

  open() {
    this.readyState = FakeUpstreamSocket.OPEN;
    this.emit("open");
  }

  close(code = 1000) {
    this.readyState = 3;
    this.emit("close", code);
  }
}

class FakeClientSocket {
  static OPEN = 1;

  readyState = FakeClientSocket.OPEN;
  messages = [];

  send(message) {
    this.messages.push(JSON.parse(message));
  }

  close() {
    this.readyState = 3;
  }
}

function createManager() {
  FakeUpstreamSocket.instances = [];
  return createMarketStreamManager({
    WebSocket: FakeUpstreamSocket,
    subscribeRequest(keys, method = "sub") {
      return JSON.stringify({ method, keys });
    },
    decodeMessage(data) {
      return JSON.parse(data.toString());
    },
    logger: { error() {} },
  });
}

test("different users keep independent Upstox streams and receive only their own feeds", () => {
  const manager = createManager();
  const firstUser = { uid: "user-1", socket: new FakeClientSocket(), keys: new Set() };
  const secondUser = { uid: "user-2", socket: new FakeClientSocket(), keys: new Set() };

  manager.attach(firstUser, "token-for-user-1");
  manager.attach(secondUser, "token-for-user-2");
  manager.setSubscriptions(firstUser, ["NSE_INDEX|Nifty 50"]);
  manager.setSubscriptions(secondUser, ["NSE_INDEX|Nifty Bank"]);

  assert.equal(FakeUpstreamSocket.instances.length, 2);
  const [firstStream, secondStream] = FakeUpstreamSocket.instances;
  assert.equal(firstStream.options.headers.Authorization, "Bearer token-for-user-1");
  assert.equal(secondStream.options.headers.Authorization, "Bearer token-for-user-2");

  firstStream.open();
  secondStream.open();
  firstStream.emit("message", Buffer.from(JSON.stringify({
    currentTs: "1000",
    feeds: {
      "NSE_INDEX|Nifty 50": { ltpc: { ltp: 100 } },
      "NSE_INDEX|Nifty Bank": { ltpc: { ltp: 200 } },
    },
  })));
  secondStream.emit("message", Buffer.from(JSON.stringify({
    currentTs: "2000",
    feeds: {
      "NSE_INDEX|Nifty 50": { ltpc: { ltp: 100 } },
      "NSE_INDEX|Nifty Bank": { ltpc: { ltp: 200 } },
    },
  })));

  const firstFeeds = firstUser.socket.messages.filter((message) => message.type === "feed");
  const secondFeeds = secondUser.socket.messages.filter((message) => message.type === "feed");
  assert.deepEqual(Object.keys(firstFeeds[0].feeds), ["NSE_INDEX|Nifty 50"]);
  assert.deepEqual(Object.keys(secondFeeds[0].feeds), ["NSE_INDEX|Nifty Bank"]);

  manager.stopAll();
});

test("tabs for the same user share one stream and separate subscription sets", () => {
  const manager = createManager();
  const firstTab = { uid: "user-1", socket: new FakeClientSocket(), keys: new Set() };
  const secondTab = { uid: "user-1", socket: new FakeClientSocket(), keys: new Set() };

  manager.attach(firstTab, "same-user-token");
  manager.attach(secondTab, "same-user-token");
  manager.setSubscriptions(firstTab, ["NSE_INDEX|Nifty 50"]);
  manager.setSubscriptions(secondTab, ["NSE_INDEX|Nifty Bank"]);

  assert.equal(FakeUpstreamSocket.instances.length, 1);
  const [stream] = FakeUpstreamSocket.instances;
  stream.open();
  stream.emit("message", Buffer.from(JSON.stringify({
    currentTs: "1000",
    feeds: {
      "NSE_INDEX|Nifty 50": { ltpc: { ltp: 100 } },
      "NSE_INDEX|Nifty Bank": { ltpc: { ltp: 200 } },
    },
  })));

  assert.deepEqual(Object.keys(firstTab.socket.messages.find((message) => message.type === "feed").feeds), ["NSE_INDEX|Nifty 50"]);
  assert.deepEqual(Object.keys(secondTab.socket.messages.find((message) => message.type === "feed").feeds), ["NSE_INDEX|Nifty Bank"]);

  manager.stopAll();
});
