"""Byte forwarding for the deployment's fixed local endpoints."""
import selectors
import socket
import socketserver

class Server(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 32

def copy_stream(first, second):
    with selectors.DefaultSelector() as active:
        active.register(first, selectors.EVENT_READ, second)
        active.register(second, selectors.EVENT_READ, first)
        while active.get_map():
            for key, _ in active.select():
                chunk = key.fileobj.recv(65536)
                if chunk:
                    key.data.sendall(chunk)
                else:
                    active.unregister(key.fileobj)
                    try:
                        key.data.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass
