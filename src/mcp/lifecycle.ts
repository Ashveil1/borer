// MCP server lifecycle.
//
// A stdio MCP server is a child process, so codez already owns its lifetime:
// it starts when a session starts and dies when the session ends. That is the
// whole contract, with two refinements:
//
//   relay — some servers (browse) need a companion daemon on a fixed port.
//           The config can name it; codez starts it before the server and
//           stops it after, so nothing is left listening on the machine when
//           codez exits. A relay that is already running is reused and left
//           alone: we only stop what we started.
//
//   probe — when a server is attached, its first tool is called once at
//           startup so a broken connection is visible immediately rather than
//           at the first real use.
//
// Set `keepAlive: true` on a server to leave its children running after exit
// (an explicitly shared relay, for example).

import { spawn, type ChildProcess } from 'node:child_process';
import type { McpServerConfig } from './client.js';

export interface RelayConfig {
  /** command that runs the companion daemon in the foreground */
  command: string;
  args?: string[];
  /** TCP port to wait for; ready when something accepts a connection */
  port?: number;
  /** how long to wait for the port, ms */
  timeoutMs?: number;
}

export interface ManagedRelay {
  config: RelayConfig;
  /** true when codez started it, false when one was already running */
  started: boolean;
  child?: ChildProcess;
  stop(): void;
}

/** probe a TCP port without a dependency */
async function waitForPort(port: number, timeoutMs: number): Promise<boolean> {
  const net = await import('node:net');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = net.connect({ port, host: '127.0.0.1' });
      const done = (value: boolean): void => {
        socket.removeAllListeners();
        socket.destroy();
        resolve(value);
      };
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
      socket.setTimeout(500, () => done(false));
    });
    if (open) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/**
 * Start a server's relay if its port is not already answering. Returns a handle
 * that stops only what this process started.
 */
export async function ensureRelay(name: string, relay: RelayConfig): Promise<ManagedRelay> {
  if (relay.port && (await waitForPort(relay.port, 300))) {
    return { config: relay, started: false, stop: () => {} };
  }
  let child: ChildProcess;
  try {
    child = spawn(relay.command, relay.args ?? [], { stdio: 'ignore', detached: false });
  } catch (err) {
    throw new Error(`${name} relay: cannot start ${relay.command}: ${err instanceof Error ? err.message : err}`);
  }
  const handle: ManagedRelay = {
    config: relay,
    started: true,
    child,
    stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    },
  };
  if (relay.port) {
    const ready = await waitForPort(relay.port, relay.timeoutMs ?? 8000);
    if (!ready) {
      handle.stop();
      throw new Error(`${name} relay did not listen on port ${relay.port} within ${relay.timeoutMs ?? 8000}ms`);
    }
  }
  return handle;
}

/** stop every relay this process started, newest first */
export function stopRelays(relays: ManagedRelay[]): void {
  for (const relay of relays) relay.stop();
}

export type { McpServerConfig };
