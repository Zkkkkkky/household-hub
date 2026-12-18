"""Opt-in loopback integration test of the gateway's actual OpenSSH client."""

import asyncio
import contextlib
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import unittest

try:
    import asyncssh
except ImportError:
    asyncssh = None

HOST = '127.0.0.1'
ROOT = Path(__file__).resolve().parent
HIDDEN = getattr(subprocess, 'CREATE_NO_WINDOW', 0)


def tunnel_spec():
    # Use gateway.mjs to build the real argument list, including the allowlisted
    # child environment. No dashboard.env, ssh-agent or production key is used.
    script = """
        import { config } from './gateway.mjs'
        const { tunnel } = config({
            HOUSEHOLD_REMOTE_ORIGIN: 'https://home.example.com',
            HOUSEHOLD_REMOTE_SECRET: 'aa'.repeat(32),
        }, {
            HOUSEHOLD_RELAY_IPV4: '127.0.0.1',
            HOUSEHOLD_SSH_BIND_IPV4: '127.0.0.1',
            HOUSEHOLD_CADDY: process.execPath,
            HOUSEHOLD_TLS_MODE: 'pem',
        })
        console.log(JSON.stringify(tunnel))
    """
    return json.loads(subprocess.check_output(
        ['node', '--input-type=module', '-e', script], cwd=ROOT, creationflags=HIDDEN,
    ))


@unittest.skipUnless(asyncssh is not None, 'optional integration test requires asyncssh')
class ReverseTunnel(unittest.IsolatedAsyncioTestCase):
    async def test_reverse_forward_and_pinned_identity(self):
        spec = tunnel_spec()
        args = spec['args']
        self.assertEqual(args[-1], 'hub-tunnel@127.0.0.1')
        forward = args.index('-R') + 1
        self.assertEqual(args[forward], '127.0.0.1:18443:127.0.0.1:19443')
        server_key = asyncssh.generate_private_key('ssh-ed25519')
        ready = asyncio.Event()
        closed = asyncio.Event()

        async def dashboard(reader, writer):
            # Exercise full-duplex streaming without any real HA data.
            try:
                for _ in range(2):
                    message = await asyncio.wait_for(reader.readline(), 5)
                    writer.write(b'home:' + message)
                    await writer.drain()
            finally:
                writer.close()
                await writer.wait_closed()

        home = await asyncio.start_server(dashboard, HOST, 0)
        self.addAsyncCleanup(home.wait_closed)
        self.addCleanup(home.close)
        with socket.socket() as sock:
            sock.bind((HOST, 0))
            target = sock.getsockname()[1]

        class MockEcs(asyncssh.SSHServer):
            def public_key_auth_supported(self):
                return True

            def validate_public_key(self, username, key):
                return username == 'hub-tunnel' and key == user_key

            def server_requested(self, host, port):
                if (host, port) != (HOST, target):
                    return False
                ready.set()
                return True

            def connection_lost(self, exc):
                if ready.is_set():
                    closed.set()

        ecs = await asyncssh.listen(HOST, 0, server_factory=MockEcs, server_host_keys=[server_key])
        self.addAsyncCleanup(ecs.wait_closed)
        self.addCleanup(ecs.close)
        # Substitute ephemeral local ports only. Keep the production trust policy.
        port = ecs.get_port()
        args[args.index('-p') + 1] = str(port)
        args[forward] = f'{HOST}:{target}:{HOST}:{home.sockets[0].getsockname()[1]}'
        with tempfile.TemporaryDirectory(prefix='hub-tunnel-') as work:
            generate = "import { createTunnelKey } from './gateway.mjs'; createTunnelKey(process.argv[1])"
            subprocess.run(['node', '--input-type=module', '-e', generate, work], cwd=ROOT,
                           check=True, creationflags=HIDDEN, stdin=subprocess.DEVNULL, timeout=10)
            user_key = asyncssh.read_public_key(Path(work, 'tunnel_key.pub'))

            @contextlib.asynccontextmanager
            async def client(pinned):
                Path(work, 'known_hosts').write_bytes(
                    f'[{HOST}]:{port} '.encode() + pinned.export_public_key())
                process = await asyncio.create_subprocess_exec(
                    spec['binary'], *args, cwd=work, env=spec['env'], creationflags=HIDDEN,
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                )
                try:
                    yield process
                finally:
                    if process.returncode is None:
                        process.kill()
                    await asyncio.wait_for(process.wait(), 5)

            async with client(asyncssh.generate_private_key('ssh-ed25519')) as wrong:
                self.assertNotEqual(await asyncio.wait_for(wrong.wait(), 8), 0)
                self.assertFalse(ready.is_set())

            async with client(server_key) as ssh:
                for _ in range(100):
                    if ssh.returncode is not None:
                        self.fail((await ssh.stderr.read()).decode(errors='replace'))
                    if ready.is_set():
                        try:
                            reader, writer = await asyncio.open_connection(HOST, target)
                            break
                        except ConnectionRefusedError:
                            pass
                    await asyncio.sleep(0.05)
                else:
                    self.fail('Loopback forward did not become ready')
                try:
                    for frame in (b'first\n', b'second\n'):
                        writer.write(frame)
                        await writer.drain()
                        self.assertEqual(await asyncio.wait_for(reader.readline(), 5), b'home:' + frame)
                finally:
                    writer.close()
                    await writer.wait_closed()
            await asyncio.wait_for(closed.wait(), 5)
            with self.assertRaises(ConnectionRefusedError):
                await asyncio.wait_for(asyncio.open_connection(HOST, target), 5)


if __name__ == '__main__':
    unittest.main()
