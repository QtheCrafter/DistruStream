import { io, type Socket } from 'socket.io-client';

export function createStreamSocket(role: 'viewer' | 'admin'): Socket {
  return io({
    path: '/socket.io',
    withCredentials: true,
    transports: ['websocket', 'polling'],
    auth: { role },
    reconnection: true,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
  });
}
