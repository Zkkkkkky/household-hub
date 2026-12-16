import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Short-lived, privately trusted leaf for the isolated gateway checks only.
export function ephemeralCert(cwd, hostname) {
    const code = `
import sys
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from datetime import datetime, timedelta, timezone
from pathlib import Path
key = ec.generate_private_key(ec.SECP256R1())
name = x509.Name([x509.NameAttribute(x509.oid.NameOID.COMMON_NAME, sys.argv[1])])
now = datetime.now(timezone.utc)
cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
    .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(minutes=1))
    .not_valid_after(now + timedelta(hours=2))
    .add_extension(x509.SubjectAlternativeName([x509.DNSName(sys.argv[1])]), critical=False)
    .sign(key, hashes.SHA256()))
Path("privkey.pem").write_bytes(key.private_bytes(serialization.Encoding.PEM,
    serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
Path("fullchain.pem").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
`
    const python = process.platform === 'win32' ? ['py', '-3'] : ['python3']
    const result = spawnSync(python[0], [...python.slice(1), '-B', '-c', code, hostname], { cwd, windowsHide: true, timeout: 15000 })
    if (result.status !== 0) throw new Error('Trial certificate requires Python 3 with cryptography')
    return readFileSync(join(cwd, 'fullchain.pem'))
}
