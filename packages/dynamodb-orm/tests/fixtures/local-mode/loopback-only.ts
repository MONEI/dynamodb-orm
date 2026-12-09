// Preloaded into a script under test: every connection that is not to this machine throws.
import net from 'node:net';

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function loopbackOnly(this: net.Socket, ...args: any[]) {
  const options = typeof args[0] === 'object' ? args[0] : {port: args[0], host: args[1]};
  const host = options.host ?? 'localhost';
  if (!['127.0.0.1', 'localhost', '::1'].includes(host) && options.path === undefined)
    throw new Error(`blocked a connection to ${host}`);
  return (connect as (...a: unknown[]) => net.Socket).apply(this, args);
} as typeof net.Socket.prototype.connect;
