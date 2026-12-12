"""Offline tests for the one-time LAN certificate issuer."""

from datetime import timedelta
from ipaddress import IPv4Address
from pathlib import Path
import ssl
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.x509.oid import ExtendedKeyUsageOID


SCRIPT = Path(__file__).with_name("generate-lan-cert.py")
ADDRESS = "10.7.0.15"


def run_generator(directory, ip=ADDRESS):
    return subprocess.run(
        [sys.executable, "-B", str(SCRIPT), "--ip", ip, "--out", str(directory)],
        capture_output=True, text=True, timeout=30,
    )


def handshake(directory, host):
    """Complete TLS entirely in memory using the generated files."""
    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.load_cert_chain(directory / "server.pem", directory / "server-key.pem")
    client = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    client.load_verify_locations(cafile=str(directory / "ca.pem"))
    to_client, to_server = ssl.MemoryBIO(), ssl.MemoryBIO()
    peers = [
        client.wrap_bio(to_client, to_server, server_hostname=host),
        server.wrap_bio(to_server, to_client, server_side=True),
    ]
    for _ in range(10):
        for peer in peers.copy():
            try:
                peer.do_handshake()
                peers.remove(peer)
            except ssl.SSLWantReadError:
                pass
        if not peers:
            return
    raise AssertionError("TLS handshake stalled")


class LanCertTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name) / "new"

    def test_certificate_chain_and_tls(self):
        result = run_generator(self.folder)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual({path.name for path in self.folder.iterdir()}, {
            "server-key.pem", "server.pem", "ca.pem", "household-lan.cer",
        })
        root = x509.load_pem_x509_certificate((self.folder / "ca.pem").read_bytes())
        leaf = x509.load_pem_x509_certificate((self.folder / "server.pem").read_bytes())
        self.assertEqual((self.folder / "household-lan.cer").read_bytes(),
                         root.public_bytes(serialization.Encoding.DER))
        self.assertIn(root.fingerprint(hashes.SHA256()).hex(":").upper(), result.stdout)
        self.assertNotIn("PRIVATE KEY", result.stdout + result.stderr)
        self.assertNotEqual(root.public_key(), leaf.public_key())
        root.verify_directly_issued_by(root)
        leaf.verify_directly_issued_by(root)
        for cert, ca in [(root, True), (leaf, False)]:
            self.assertGreaterEqual(cert.public_key().key_size, 2048)
            self.assertEqual(cert.signature_hash_algorithm.name, "sha256")
            constraints = cert.extensions.get_extension_for_class(x509.BasicConstraints)
            usage = cert.extensions.get_extension_for_class(x509.KeyUsage)
            self.assertTrue(constraints.critical and usage.critical)
            self.assertEqual(constraints.value, x509.BasicConstraints(ca, 0 if ca else None))
            self.assertEqual(usage.value.key_cert_sign, ca)
        self.assertGreater(root.not_valid_after_utc, leaf.not_valid_after_utc)
        duration = leaf.not_valid_after_utc - leaf.not_valid_before_utc
        self.assertTrue(timedelta(days=365) <= duration < timedelta(days=366))
        self.assertEqual(list(leaf.extensions.get_extension_for_class(x509.SubjectAlternativeName).value),
                         [x509.IPAddress(IPv4Address(ADDRESS))])
        self.assertEqual(list(leaf.extensions.get_extension_for_class(x509.ExtendedKeyUsage).value),
                         [ExtendedKeyUsageOID.SERVER_AUTH])
        handshake(self.folder, ADDRESS)
        with self.assertRaises(ssl.SSLCertVerificationError):
            handshake(self.folder, "10.7.0.16")

    def test_private_ipv4_only(self):
        for address in ("127.0.0.1", "0.0.0.0", "100.64.0.1", "169.254.0.1",
                        "172.32.0.1", "::1", "192.0.2.1", "invalid"):
            self.assertNotEqual(run_generator(self.folder, address).returncode, 0)
            self.assertFalse(self.folder.exists())

    def test_refuses_existing_output_and_never_reuses_issuer(self):
        first = run_generator(self.folder, "172.16.1.2")
        self.assertEqual(first.returncode, 0, first.stderr)
        original = (self.folder / "ca.pem").read_bytes()
        self.assertNotEqual(run_generator(self.folder).returncode, 0)
        self.assertEqual(original, (self.folder / "ca.pem").read_bytes())
        other = self.folder.with_name("other")
        second = run_generator(other, "192.168.0.9")
        self.assertEqual(second.returncode, 0, second.stderr)
        root_a = x509.load_pem_x509_certificate(original)
        root_b = x509.load_pem_x509_certificate((other / "ca.pem").read_bytes())
        self.assertNotEqual(root_a.public_key(), root_b.public_key())


if __name__ == "__main__":
    unittest.main()
