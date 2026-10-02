import dgram from "node:dgram";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import tls from "node:tls";

const denied = (): never => {
  throw new Error("Benchmark network access is disabled");
};
globalThis.fetch = async () => denied();
http.request = denied;
http.get = denied;
https.request = denied;
https.get = denied;
net.connect = denied;
net.createConnection = denied;
net.Socket.prototype.connect = denied;
tls.connect = denied;
dgram.createSocket = denied;
http2.connect = denied;
Object.defineProperty(globalThis, "WebSocket", {
  configurable: true,
  value: class {
    constructor() {
      denied();
    }
  },
});
syncBuiltinESMExports();
